import { connect } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LinkSession } from '../../src/hub/link-session'
import { BATCH_MAX } from '../../src/hub/mcp-endpoint'
import { sleep, startTestHub, TestDevice, type TestHub, waitFor } from './helpers'
import { App, answerOf, mcpUrl, Operator, postMcp, toolCall, waitsForMail } from './link-helpers'

// What one linked app can take from the hub, from the others and from the browsers.

let hub: TestHub
let operator: Operator
const apps: App[] = []
const devices: TestDevice[] = []

beforeEach(async () => {
  hub = await startTestHub()
  operator = await Operator.signedIn(hub)
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const d of devices.splice(0)) {
    expect(d.invalidFrames).toEqual([])
    await d.disconnect()
  }
  expect(operator.ui.invalid).toEqual([])
  operator.ui.close()
  await hub.stop()
})

async function linked(name: string, peerTalk = true) {
  const { link, token } = await operator.addLink(name, peerTalk)
  const app = await App.connect(hub, token)
  apps.push(app)
  return { link, token, app }
}

const share = (app: App, name: string, content = 'text') =>
  app.call('artifact', { action: 'share', name, content })

describe('two linked apps are strangers to each other, although they share a machine', () => {
  it('and cannot replace what the other one shared', async () => {
    const one = await linked('one')
    const two = await linked('two')
    expect(await share(one.app, 'spec.md', 'the plan')).toContain('Shared spec.md v1')
    expect(await share(two.app, 'spec.md', 'another plan')).toContain(
      "'spec.md' was first shared by one@mcp, so only that agent can add versions of it.",
    )
    expect(await two.app.call('artifact', { action: 'get', name: 'spec.md' })).toContain('the plan')
    expect(await share(one.app, 'spec.md', 'a better plan')).toContain('Shared spec.md v2')
    // The operator can allow it, as for machines. Then nobody pushes out the versions of the other.
    hub.core.artifacts.allowOthers('spec.md', true, 'operator')
    hub.core.limits.artifactVersionsKept = 1
    expect(await share(two.app, 'spec.md', 'their plan')).toContain('Shared spec.md v3')
    hub.core.artifacts.prune(Date.now())
    const versions = () => hub.core.db.listArtifacts(10).map((a) => a.version)
    expect(versions()).toEqual([3, 2])
  })

  it('and do not use up its messages, text, uploads, storage or meetings', async () => {
    const { limits } = hub.core
    const one = await linked('one')
    const two = await linked('two')
    const say = (app: App) => app.call('send', { to: 'operator', text: 'hello there' })
    const meet = (app: App) => app.call('meeting', { action: 'start', topic: 'Plan' })

    limits.deviceMessagesPerMinute = 1
    expect(await say(one.app)).toMatch(/^Sent/)
    expect(await say(one.app)).toMatch(/^Slow down/)
    expect(await say(two.app)).toMatch(/^Sent/)

    limits.deviceMessagesPerMinute = 100
    limits.deviceMessageBytesPerMinute = 30
    expect(await say(one.app)).toMatch(/^Sent/)
    expect(await say(one.app)).toMatch(/^Slow down/)
    expect(await say(two.app)).toMatch(/^Sent/)

    limits.deviceArtifactBytesPerMinute = 10
    expect(await share(one.app, 'one.md', '1234567')).toContain('Shared')
    expect(await share(one.app, 'one.md', '1234567')).toMatch(/^Slow down/)
    expect(await share(two.app, 'two.md', '1234567')).toContain('Shared')

    limits.deviceArtifactBytesPerMinute = 1000
    limits.deviceArtifactQuota = 14
    expect(await share(one.app, 'one.md', '1234567')).toContain('Shared')
    expect(await share(one.app, 'one.md', '1234567')).toContain(
      'space for artifacts of this computer is full',
    )
    expect(await share(two.app, 'two.md', '1234567')).toContain('Shared')

    limits.openMeetingsPerDevice = 1
    expect(await meet(one.app)).toContain('Started')
    expect(await meet(one.app)).toContain('already host 1 open meetings')
    expect(await meet(two.app)).toContain('Started')
  })
})

/** Runs `fn` and returns the longest time in which the event loop did nothing else. */
async function longestStall(fn: () => Promise<unknown>): Promise<number> {
  let longest = 0
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }, 5)
  try {
    await fn()
    await sleep(10)
  } finally {
    clearInterval(timer)
  }
  return longest
}

describe('one linked app cannot flood the office', () => {
  it('with batches', async () => {
    const { token } = await linked('cursor', false)
    const batch = (n: number) => Array.from({ length: n }, (_, i) => toolCall('status', { text: `${i}` }, i))
    expect((await postMcp(hub, token, batch(BATCH_MAX))).status).toBe(200)
    const refused = await postMcp(hub, token, batch(BATCH_MAX + 1))
    expect(refused.status).toBe(400)
    expect(await refused.text()).toContain('at most 10 requests')
  })

  it('with requests: each one in a batch counts', async () => {
    const { token } = await linked('cursor', false)
    const batch = Array.from({ length: BATCH_MAX }, (_, i) => toolCall('whoami', {}, i))
    const statuses: number[] = []
    let last: Response | undefined
    for (let i = 0; i < 12; i++) {
      last = await postMcp(hub, token, batch)
      statuses.push(last.status)
    }
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(8)
    expect(last?.status).toBe(429)
    expect(last?.headers.get('retry-after')).toBe('5')
    // Another app is not affected.
    expect(await (await linked('codex', false)).app.call('whoami')).toContain('You are codex@mcp')
  })

  it('with changes of its status, for browsers and machines', async () => {
    const mac = await TestDevice.online(hub, 'mac')
    devices.push(mac)
    const { link, app } = await linked('cursor', false)
    await sleep(1100)
    const about = () =>
      mac.frames.items.filter(
        (f) =>
          (f.t === 'agent.status' && f.agentId === link.agentId) ||
          (f.t === 'agent.update' && f.agent.agentId === link.agentId),
      ).length
    const before = about()
    for (let i = 1; i <= 30; i++) await app.call('status', { text: `step ${i}` })
    expect(about() - before).toBeLessThanOrEqual(2)
    // The last one always arrives.
    await waitFor(() => hub.core.db.getAgent(link.agentId)?.status.note === 'step 30', 3000, 'the last note')
  })

  it('by naming another app in every request', async () => {
    const { token } = await linked('cursor', false)
    await sleep(1100)
    const count = () => operator.ui.frames.items.filter((f) => f.t === 'links').length
    const before = count()
    for (let i = 0; i < 10; i++) {
      const clientInfo = { name: i % 2 ? 'codex' : 'cursor', version: `${i}` }
      const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo }
      await postMcp(hub, token, { jsonrpc: '2.0', id: i, method: 'initialize', params })
    }
    expect(count() - before).toBeLessThanOrEqual(2)
  })
})

describe('the search for secrets, which holds up the whole hub', () => {
  // The worst text the tester found: every "eyJ" could be the start of a token.
  const slow = (chars: number) => 'eyJ'.repeat(Math.floor(chars / 3))

  it('does not run for messages over the limits', async () => {
    const { app } = await linked('cursor', false)
    hub.core.policy.patch({ rate: { perAgentPerMinute: 1 } })
    expect(await app.call('send', { to: 'operator', text: 'hello' })).toMatch(/^Sent/)
    const search = vi.spyOn(LinkSession.prototype, 'chargeScrub')
    expect(await app.call('send', { to: 'operator', text: slow(16_000) })).toMatch(/^Slow down/)
    expect(search).not.toHaveBeenCalled()
    search.mockRestore()
  })

  it('takes a limited amount of text, in one call and per minute', async () => {
    const { app } = await linked('cursor')
    hub.core.policy.patch({ rate: { perAgentPerMinute: 600 } })
    expect(await share(app, 'big.md', 'x'.repeat(300 * 1024))).toContain('one call may carry at most 256 KB')
    const answers: string[] = []
    for (let i = 0; i < 9; i++) answers.push(await share(app, 'big.md', 'x'.repeat(250 * 1024)))
    expect(answers[7]).toContain('Shared big.md v8')
    expect(answers[8]).toMatch(/^Slow down: you sent too much text in the last minute/)
  })

  it('never stops the hub for long', async () => {
    const { token } = await linked('cursor')
    const args = { action: 'share', name: 'slow.md', content: slow(250 * 1024) }
    const stall = await longestStall(async () => {
      expect(JSON.stringify(await answerOf(await postMcp(hub, token, toolCall('artifact', args))))).toContain(
        'Shared slow.md v1',
      )
    })
    expect(stall).toBeLessThan(1000)
  })
})

describe('switching off the access to other agents', () => {
  it('holds for a request whose body was still on its way', async () => {
    const { link, token, app } = await linked('cursor')
    await share(app, 'plan.md', 'SECRET PLAN')
    const { host, hostname, port, pathname } = mcpUrl(hub)
    const body = JSON.stringify(toolCall('artifact', { action: 'get', name: 'plan.md' }))
    const socket = connect(Number(port), hostname)
    let answer = ''
    socket.on('data', (c) => {
      answer += c.toString()
    })
    socket.write(
      [
        `POST ${pathname} HTTP/1.1`,
        `Host: ${host}`,
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        'Accept: application/json, text/event-stream',
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        body.slice(0, 5),
      ].join('\r\n'),
    )
    await sleep(100)
    await operator.post(`/api/links/${link.linkId}`, { peerTalk: false })
    socket.write(body.slice(5))
    await waitFor(() => answer.includes('HTTP/1.1'), 3000, 'an answer')
    await sleep(50)
    expect(answer).toMatch(/^HTTP\/1.1 410 /)
    expect(answer).not.toContain('SECRET PLAN')
    socket.destroy()
  })

  it('ends calls that wait', async () => {
    const { link, token } = await linked('cursor')
    const waiting = postMcp(hub, token, toolCall('inbox', { wait_seconds: 45 }))
      .then((r) => r.text())
      .catch(() => 'ended')
    await waitsForMail(hub, link.agentId)
    const started = Date.now()
    await operator.post(`/api/links/${link.linkId}`, { peerTalk: false })
    expect(await waiting).not.toContain('No new messages')
    expect(Date.now() - started).toBeLessThan(3000)
  })
})
