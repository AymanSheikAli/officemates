import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HubCore } from '../../../src/hub/core'
import { homePaths } from '../../../src/shared/paths'
import {
  FakeMcp,
  joinHome,
  projectDir,
  startTestDaemon,
  startTestHub,
  type TestDaemon,
  type TestHub,
  tempDir,
  waitConnected,
  waitFor,
} from '../helpers'

// Regression tests for the correctness review: agent identity, machine names, meetings missed while
// offline and early acks.

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function hubFor(): Promise<{ hub: TestHub; core: HubCore }> {
  const hub = await startTestHub()
  cleanups.push(() => hub.stop())
  return { hub, core: hub.handle.core as HubCore }
}

/** A joined home, removed after the test (after its daemon stopped). */
async function joined(hub: TestHub, machine: string): Promise<string> {
  const home = await joinHome(hub.handle, machine)
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  return home
}

async function daemon(home: string): Promise<TestDaemon> {
  const d = await startTestDaemon(home)
  cleanups.push(() => d.stop())
  await waitConnected(d)
  return d
}

function work(): string {
  const dir = tempDir('omr-')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function session(mcp: FakeMcp): FakeMcp {
  cleanups.push(() => mcp.stop())
  return mcp
}

describe('finding: folders that resolve to the same agent name', () => {
  it('keep one id, one name and one desk across sessions', async () => {
    const { hub, core } = await hubFor()
    const mac = await daemon(await joined(hub, 'mac'))
    const root = projectDir(work(), 'api')
    const sub = join(root, 'packages', 'server')
    mkdirSync(sub, { recursive: true })
    const first = session(await FakeMcp.connect(mac, { cwd: root }))
    expect(first.name).toBe('api')
    first.stop()
    await waitFor(() => core.db.getAgent(first.agentId)?.online === false, 4000, 'first session offline')
    const ids: string[] = []
    const names: string[] = []
    for (let i = 0; i < 3; i++) {
      const s = session(await FakeMcp.connect(mac, { cwd: sub }))
      const row = await waitFor(() => core.db.getAgent(s.agentId), 4000, 'agent on the hub')
      await waitFor(() => mac.core.registry.get(s.agentId)?.name === row.name, 4000, 'hub name adopted')
      ids.push(s.agentId)
      names.push(row.name)
      s.stop()
      await waitFor(() => core.db.getAgent(s.agentId)?.online === false, 4000, 'session offline')
    }
    expect(new Set(ids).size).toBe(1)
    expect(new Set(names).size).toBe(1)
    expect(ids[0]).not.toBe(first.agentId)
    expect(core.db.listAgentsByDevice(mac.handle.deviceId)).toHaveLength(2)
  })
})

describe('finding: the hub renamed the machine', () => {
  it('the daemon takes the hub name for its handles, and messages reach the right machine', async () => {
    const { hub, core } = await hubFor()
    const homeA = await joined(hub, 'mac')
    const homeB = await joined(hub, 'mac')
    const a = await daemon(homeA)
    const b = await daemon(homeB)
    expect(core.db.getDevice(b.handle.deviceId)?.name).toBe('mac-2')
    await waitFor(() => b.core.machine === 'mac-2', 4000, 'machine name from the hub')
    const saved = JSON.parse(readFileSync(homePaths(homeB).config, 'utf8')) as { name: string }
    expect(saved.name).toBe('mac-2')
    const dir = work()
    const feA = session(await FakeMcp.connect(a, { cwd: projectDir(dir, 'frontend') }))
    const feB = session(await FakeMcp.connect(b, { cwd: projectDir(join(dir, 'b'), 'frontend') }))
    const be = session(await FakeMcp.connect(a, { cwd: projectDir(dir, 'backend') }))
    expect(feB.handle).toBe('frontend@mac-2')
    expect((await feB.tool('whoami')).text).toContain('frontend@mac-2')
    await waitFor(
      () => a.core.mirror.agents.get(feB.agentId)?.online && b.core.mirror.agents.get(be.agentId)?.online,
      4000,
      'everyone visible',
    )
    const sent = await be.tool('send', { to: 'frontend@mac-2', text: 'for the second mac' })
    expect(sent.isError).toBeFalsy()
    await waitFor(
      () =>
        b.core.inbox
          .get(feB.agentId)
          .pending()
          .some((i) => i.envelope.text === 'for the second mac'),
      4000,
      'message on machine B',
    )
    expect(
      a.core.inbox
        .get(feA.agentId)
        .all()
        .some((i) => i.envelope.text === 'for the second mac'),
    ).toBe(false)
  })
})

describe('finding: a meeting held while a member machine was offline', () => {
  it('delivers its messages and end notice when the machine comes back', async () => {
    const { hub, core } = await hubFor()
    const macHome = await joined(hub, 'mac')
    let mac = await daemon(macHome)
    const srv = await daemon(await joined(hub, 'server'))
    const dir = work()
    const fe = session(await FakeMcp.connect(mac, { cwd: projectDir(dir, 'frontend') }))
    const be = session(await FakeMcp.connect(srv, { cwd: projectDir(dir, 'backend') }))
    await waitFor(() => srv.core.mirror.agents.get(fe.agentId)?.online, 4000, 'frontend visible')
    fe.stop()
    await mac.stop()
    await waitFor(() => !core.devices.has(mac.handle.deviceId), 4000, 'mac offline')
    const started = await be.tool('meeting', { action: 'start', topic: 'Totals', with: ['frontend@mac'] })
    expect(started.isError).toBeFalsy()
    await be.tool('send', { to: 'Totals', text: 'decision: total is in cents' })
    const ended = await be.tool('meeting', { action: 'end', meeting: 'Totals', summary: 'cents everywhere' })
    expect(ended.isError).toBeFalsy()
    mac = await startTestDaemon(macHome)
    cleanups.push(() => mac.stop())
    await waitConnected(mac)
    const texts = () =>
      mac.core.inbox
        .get(fe.agentId)
        .all()
        .map((i) => i.envelope.text)
    await waitFor(() => texts().length >= 3, 4000, 'invite, message and end notice')
    expect(texts().some((t) => t === 'decision: total is in cents')).toBe(true)
    expect(texts().some((t) => /ended/i.test(t) && t.includes('cents everywhere'))).toBe(true)
    expect(mac.log.text()).not.toContain('message for an unknown meeting')
    // Nothing was acked behind the agent's back: the hub still waits for all three.
    await new Promise((r) => setTimeout(r, 200))
    expect(core.db.listUndelivered(mac.handle.deviceId, { onlyUnsent: false })).toHaveLength(3)
  })
})

describe('finding: the hub is acked before every local copy is final', () => {
  it('waits for the second local member when the asker consumed the answer', async () => {
    const { hub, core } = await hubFor()
    const mac = await daemon(await joined(hub, 'mac'))
    const srv = await daemon(await joined(hub, 'server'))
    const dir = work()
    const asker = session(await FakeMcp.connect(mac, { cwd: projectDir(dir, 'frontend') }))
    const member = session(await FakeMcp.connect(mac, { cwd: projectDir(dir, 'designer') }))
    const answerer = session(await FakeMcp.connect(srv, { cwd: projectDir(dir, 'backend') }))
    await waitFor(
      () =>
        mac.core.mirror.agents.get(answerer.agentId)?.online && srv.core.mirror.agents.get(member.agentId),
      4000,
      'everyone visible',
    )
    const started = await asker.tool('meeting', { action: 'start', topic: 'Units', with: ['backend@server'] })
    expect(started.isError).toBeFalsy()
    // The asker is the first local member (members are ordered by join time).
    await new Promise((r) => setTimeout(r, 5))
    await waitFor(() => mac.core.mirror.meetings.size > 0, 4000, 'meeting known on mac')
    expect((await member.tool('meeting', { action: 'join', meeting: 'Units' })).isError).toBeFalsy()
    const asking = asker.tool('ask', { to: 'Units', question: 'Cents or dollars?', wait_seconds: 20 })
    const ask = await waitFor(
      () =>
        srv.core.inbox
          .get(answerer.agentId)
          .pending()
          .find((i) => i.envelope.type === 'ask'),
      4000,
      'ask at the answerer',
    )
    const replied = await answerer.tool('reply', { message_id: ask.envelope.id, text: 'Cents.' })
    const answerId = /\((m_[0-9a-z]{26})\)/.exec(replied.text)?.[1] ?? ''
    expect(answerId).not.toBe('')
    const answered = await asking
    expect(answered.text).toContain('Cents.')
    const copy = await waitFor(
      () => mac.core.inbox.get(member.agentId).get(answerId),
      4000,
      "the other member's copy",
    )
    expect(copy.state).toBe('pending')
    await new Promise((r) => setTimeout(r, 300))
    expect(core.db.deliveryCounts([answerId]).get(answerId)?.acked ?? 0).toBe(0)
  })
})
