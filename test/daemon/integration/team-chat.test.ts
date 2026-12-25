import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { HubCore } from '../../../src/hub/core'
import type { HookResult } from '../../../src/shared/ipc'
import type { Envelope } from '../../../src/shared/protocol'
import {
  contextOf,
  FakeMcp,
  FakeRuntime,
  joinHome,
  projectDir,
  sleep,
  startListener,
  startTestDaemon,
  startTestHub,
  type TestDaemon,
  type TestHub,
  tempDir,
  waitConnected,
  waitFor,
} from '../helpers'
import { TeamChat } from '../team-chat'

// The office chat between a hub and a daemon: what the operator writes reaches the sessions, and what they answer
// reaches the hub, signed, through restarts of either side.

const work = tempDir('omw-')
let hub: TestHub
let office: TeamChat
let mac: TestDaemon
let web: FakeMcp
let api: FakeMcp

beforeAll(async () => {
  hub = await startTestHub()
  office = new TeamChat(hub.handle)
})
afterAll(async () => hub?.stop())

beforeEach(async () => {
  mac = await startTestDaemon(await joinHome(hub.handle, `mac${Math.random().toString(36).slice(2, 7)}`), {
    tunables: { maxPeerChain: 3 },
  })
  await waitConnected(mac)
  web = await FakeMcp.connect(mac, { cwd: projectDir(work, 'web'), runtime: new FakeRuntime() })
  api = await FakeMcp.connect(mac, { cwd: projectDir(work, 'api'), runtime: new FakeRuntime() })
  const upserted = () => [web, api].every((s) => mac.core.registry.get(s.agentId)?.upserted)
  await waitFor(upserted, 4000, 'agents known to the hub')
})
afterEach(async () => {
  web?.stop()
  api?.stop()
  await mac?.stop()
})

const pending = (s: FakeMcp) => mac.core.inbox.get(s.agentId).pending().length

/** The idle session is woken and its turn starts; returns the wake text. */
async function wake(s: FakeMcp, promptId: string): Promise<string> {
  const { result, client } = await startListener(mac, s.runtime, s.sessionId)
  const r = await result
  client.close()
  expect(r.exitCode).toBe(2)
  await s.hook('UserPromptSubmit', { prompt_id: promptId, prompt: r.stderr })
  return r.stderr ?? ''
}

const stop = (s: FakeMcp, promptId: string, text: string): Promise<HookResult> =>
  s.hook('Stop', { prompt_id: promptId, stop_hook_active: 'true', last_assistant_message: text })

const answer = (messageId: string): Promise<Envelope> =>
  waitFor(() => office.answersTo(messageId)[0], 8000, 'the answer at the hub')

describe('the office chat', () => {
  it('wakes every session the operator wrote to; each one answers for itself', async () => {
    const id = office.say([web, api], 'status please')
    const wakes = await Promise.all([wake(web, 'p1'), wake(api, 'p1')])
    for (const text of wakes) {
      expect(text).toContain('status please')
      expect(text).toContain(`to="`)
      expect(text).toContain(web.handle)
      expect(text).toContain(api.handle)
    }
    await stop(web, 'p1', 'The page is up.')
    await stop(api, 'p1', 'The API is up.')
    await waitFor(() => office.answersTo(id).length === 2, 4000, 'both answers')
    const from = Object.fromEntries(
      office.answersTo(id).map((e) => [e.from.kind === 'agent' ? e.from.agentId : '', [e.type, e.text]]),
    )
    expect(from).toEqual({
      [web.agentId]: ['answer', 'The page is up.'],
      [api.agentId]: ['answer', 'The API is up.'],
    })
  })

  it('names no addressees when there is one', async () => {
    office.say([web], 'only you')
    expect(await wake(web, 'p1')).not.toMatch(/<officemates-message [^>]* to="/)
  })

  it('takes a question to the operator and brings the answer back with it', async () => {
    const asked = await web.tool('ask', { to: 'operator', question: 'Deploy on Friday?', wait_seconds: 0 })
    expect(asked.text).toContain('Asked the operator')
    await stop(web, 'p0', '')
    const question = office.written.at(-1) as Envelope
    expect(question).toMatchObject({ type: 'ask', text: 'Deploy on Friday?' })
    office.say([web], 'No, Monday.', { replyTo: question.id })
    const text = await wake(web, 'p1')
    expect(text).toContain(`reply-to="${question.id}"`)
    expect(text).toContain('question="Deploy on Friday?"')
    expect(text).toContain('No, Monday.')
  })

  it('hands the answer straight to a session that waits for it', async () => {
    const waiting = web.tool('ask', { to: 'operator', question: 'Ship it?', wait_seconds: 20 })
    const question = await waitFor(
      () => office.written.find((e) => e.text === 'Ship it?'),
      4000,
      'question at the hub',
    )
    office.say([web], 'Ship it.', { replyTo: question.id })
    const r = await waiting
    expect(r.text).toContain(`Answer to your question ${question.id}`)
    expect(r.text).toContain('Ship it.')
  })

  it('reaches a session that colleagues kept busy until the loop fuse blew', async () => {
    const agent = mac.core.registry.get(web.agentId)
    if (!agent) throw new Error('no agent')
    agent.turns.peerChain = 3
    expect(mac.core.fuseTripped(agent)).toBe(true)
    office.say([web], 'stop talking to each other')
    expect(await wake(web, 'p1')).toContain('stop talking to each other')
  })
})

describe('restarts', () => {
  it('of the daemon in the middle of a turn do not cost the operator the answer', async () => {
    const id = office.say([web], 'long job')
    await wake(web, 'p1')
    await mac.stop()
    web.close()
    api.close()
    mac = await startTestDaemon(mac.home)
    await waitConnected(mac)
    const { runtime, sessionId } = web
    web = await FakeMcp.connect(mac, { cwd: projectDir(work, 'web'), runtime, sessionId })
    await stop(web, 'p1', 'Finished.')
    expect(await answer(id)).toMatchObject({ type: 'answer', text: 'Finished.' })
  })

  it('of the connection hold the answer until the hub is back', async () => {
    const id = office.say([web], 'still there?')
    await wake(web, 'p1')
    for (const conn of (hub.handle.core as HubCore).devices.values()) conn.close(1012, 'restart')
    await waitFor(() => !mac.core.link.connected, 4000, 'disconnected')
    await stop(web, 'p1', 'Still here.')
    expect(office.answersTo(id)).toEqual([])
    expect(await answer(id)).toMatchObject({ text: 'Still here.' })
    await sleep(100)
    expect(office.answersTo(id)).toHaveLength(1)
  })
})

describe('in the middle of a turn', () => {
  it('a message is answered with reply, and the final text stays on the machine', async () => {
    await web.hook('UserPromptSubmit', { prompt_id: 'u1', prompt: 'refactor' })
    const id = office.say([web], 'how long still?')
    await waitFor(() => pending(web) === 1, 4000, 'message')
    const ctx = contextOf(await web.hook('PostToolBatch', { prompt_id: 'u1', tool_calls: '[]' }))
    expect(ctx).toContain('how long still?')
    expect((await web.tool('reply', { message_id: id, text: 'five minutes' })).isError).toBeUndefined()
    expect(await answer(id)).toMatchObject({ type: 'answer', text: 'five minutes' })
    await stop(web, 'u1', 'Refactored the parser for you.')
    await sleep(150)
    expect(office.written.some((e) => e.text.includes('Refactored'))).toBe(false)
  })
})
