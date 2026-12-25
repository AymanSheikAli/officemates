import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HubCore } from '../../../src/hub/core'
import {
  contextOf,
  FakeMcp,
  joinHome,
  projectDir,
  sleep,
  startTestDaemon,
  startTestHub,
  type TestDaemon,
  type TestHub,
  tempDir,
  waitConnected,
  waitFor,
} from '../helpers'
import { TeamChat } from '../team-chat'

// Two machines, one hub. Agents talk through FakeMcp exactly like the MCP server does over IPC.

const SECRET_SCRUB = (text: string) => {
  const kinds: string[] = []
  let count = 0
  const out = text.replace(/SECRET-[A-Z0-9]{6,}/g, () => {
    count++
    if (!kinds.includes('test-secret')) kinds.push('test-secret')
    return '[REDACTED:test-secret]'
  })
  return { text: out, count, kinds }
}

describe('messaging between two daemons', () => {
  let hub: TestHub
  let mac: TestDaemon
  let srv: TestDaemon
  let fe: FakeMcp
  let be: FakeMcp
  const work = tempDir('omw-')
  let hubCore: HubCore
  let office: TeamChat

  beforeAll(async () => {
    hub = await startTestHub()
    hubCore = hub.handle.core as HubCore
    office = new TeamChat(hub.handle)
    mac = await startTestDaemon(await joinHome(hub.handle, 'mac'), { deps: { scrub: SECRET_SCRUB } })
    srv = await startTestDaemon(await joinHome(hub.handle, 'server'), { deps: { scrub: SECRET_SCRUB } })
    await waitConnected(mac)
    await waitConnected(srv)
    fe = await FakeMcp.connect(mac, { cwd: projectDir(work, 'frontend') })
    be = await FakeMcp.connect(srv, { cwd: projectDir(work, 'backend') })
    await waitFor(
      () => mac.core.mirror.agents.get(be.agentId)?.online && srv.core.mirror.agents.get(fe.agentId)?.online,
      4000,
      'agents visible',
    )
  })

  afterAll(async () => {
    fe?.stop()
    be?.stop()
    await mac?.stop()
    await srv?.stop()
    await hub?.stop()
  })

  const pendingFor = (d: TestDaemon, m: FakeMcp) => d.core.inbox.get(m.agentId).pending()
  const unacked = (d: TestDaemon) =>
    hubCore.db.listUndelivered(d.handle.deviceId, { onlyUnsent: false }).map((m) => m.envelope.id)

  it('registers agents with handles and shows them to each other', async () => {
    expect(fe.handle).toBe('frontend@mac')
    expect(be.handle).toBe('backend@server')
    const who = await be.tool('whoami')
    expect(who.text).toContain('You are backend@server (claude-code, interactive)')
    expect(who.text).toContain('Connection: connected.')
    expect(who.text).toContain('Colleagues online: 1 (frontend@mac)')
    const list = await be.tool('colleagues')
    expect(list.text).toContain('- frontend@mac · claude-code · idle')
  })

  it('delivers a chat exactly once and acks the hub only after the hand-off', async () => {
    const sent = await fe.tool('send', { to: 'backend', text: 'FYI the build is green' })
    expect(sent.text).toMatch(/^Sent to backend@server \(m_[0-9a-z]{26}\)\. No reply expected\.$/)
    const id = /\((m_[0-9a-z]{26})\)/.exec(sent.text)?.[1] ?? ''
    await waitFor(() => pendingFor(srv, be).length === 1, 4000, 'stored')
    await sleep(100)
    expect(unacked(srv)).toContain(id)
    const ups = await be.hook('UserPromptSubmit', { prompt_id: 'p1', prompt: 'carry on' })
    expect(contextOf(ups)).toContain('FYI the build is green')
    expect(contextOf(ups)).toContain(`id="${id}" from="frontend@mac" vendor="claude-code" type="chat"`)
    await waitFor(() => !unacked(srv).includes(id), 4000, 'acked after hand-off')
    const again = await be.hook('PostToolBatch', { prompt_id: 'p1', tool_calls: '[]' })
    expect(again.stdout).toBe('{}')
    const inbox = await be.tool('inbox')
    expect(inbox.text).toContain('No new messages.')
  })

  it('ask waits for the answer and consumes it; reply goes back to the asker', async () => {
    const asking = fe.tool('ask', {
      to: 'backend@server',
      question: 'Which currency field do you use?',
      wait_seconds: 10,
    })
    await waitFor(() => pendingFor(srv, be).some((i) => i.envelope.type === 'ask'), 4000, 'ask stored')
    const ask = pendingFor(srv, be).find((i) => i.envelope.type === 'ask')
    const ctx = contextOf(await be.hook('PostToolBatch', { prompt_id: 'p1', tool_calls: '[]' }))
    expect(ctx).toContain('type="ask"')
    expect(ctx).toContain('Asks expect an answer through the officemates reply tool')
    const replied = await be.tool('reply', {
      message_id: ask?.envelope.id,
      text: 'We use ISO 4217 codes in `currency`.',
    })
    expect(replied.text).toMatch(/^Replied to frontend@mac \(m_/)
    const answer = await asking
    expect(answer.text).toContain(`Answer to your question ${ask?.envelope.id}:`)
    expect(answer.text).toContain('We use ISO 4217 codes')
    expect(answer.text).toContain('type="answer"')
    // Consumed by the ask: never delivered a second time.
    const answerItem = mac.core.inbox
      .get(fe.agentId)
      .all()
      .find((i) => i.envelope.type === 'answer')
    expect(answerItem?.state).toBe('consumed')
    expect((await fe.hook('UserPromptSubmit', { prompt_id: 'f1', prompt: 'next' })).stdout).toBe('{}')
    await waitFor(() => !unacked(mac).includes(answerItem?.envelope.id ?? ''), 4000, 'answer acked')
  })

  it('an unanswered ask says so; the late answer arrives through the inbox', async () => {
    const res = await fe.tool('ask', { to: 'backend', question: 'Is the migration done?', wait_seconds: 1 })
    expect(res.text).toMatch(
      /^Asked backend@server \(m_[0-9a-z]{26}\)\. No answer yet; it will arrive in your context automatically/,
    )
    const askId = /\((m_[0-9a-z]{26})\)/.exec(res.text)?.[1] ?? ''
    await waitFor(() => srv.core.inbox.get(be.agentId).get(askId), 4000, 'ask stored')
    await be.tool('reply', { message_id: askId, text: 'Yes, done at 10:40.' })
    await waitFor(() => pendingFor(mac, fe).length > 0, 4000, 'late answer stored')
    const box = await fe.tool('inbox')
    expect(box.text).toContain('Yes, done at 10:40.')
    expect(box.text).toContain(`reply-to="${askId}"`)
    expect(box.text).toMatch(/cursor: \d+/)
    expect(box.text).toContain('Next: ')
  })

  it('inbox waits for a message and supports re-reading after a cursor', async () => {
    const waiting = be.tool('inbox', { wait_seconds: 10 })
    await sleep(150)
    await fe.tool('send', { to: 'backend', text: 'wake up, inbox' })
    const got = await waiting
    expect(got.text).toContain('wake up, inbox')
    const reread = await be.tool('inbox', { cursor: 0 })
    expect(reread.text).toContain('wake up, inbox')
    expect(reread.text).toContain('FYI the build is green')
    const empty = await be.tool('inbox', { wait_seconds: 0 })
    expect(empty.text).toContain('No new messages.')
  })

  it('scrubs secrets before they leave and says so; the receiver sees the redaction', async () => {
    const sent = await fe.tool('send', { to: 'backend', text: 'use key SECRET-ABC12345 for staging' })
    expect(sent.text).toContain(
      'Officemates redacted 1 secret (test-secret) from your message before it left this machine.',
    )
    await waitFor(() => pendingFor(srv, be).length > 0, 4000, 'stored')
    const item = pendingFor(srv, be).at(-1)
    expect(item?.envelope.text).toBe('use key [REDACTED:test-secret] for staging')
    expect(item?.envelope.redactions).toEqual({ count: 1, kinds: ['test-secret'] })
    const ctx = contextOf(await be.hook('PostToolBatch', { prompt_id: 'p1', tool_calls: '[]' }))
    expect(ctx).toContain('redacted="1"')
    expect(ctx).not.toContain('SECRET-ABC12345')
  })

  it('drops identical repeats and tells the receiver', async () => {
    await fe.tool('send', { to: 'backend', text: 'Please review PR 42 when you can' })
    await fe.tool('send', { to: 'backend', text: 'please review PR 42 when you can ' })
    await waitFor(
      () =>
        srv.core.inbox
          .get(be.agentId)
          .all()
          .filter(
            (i) => i.envelope.text.startsWith('Please review') || i.envelope.text.startsWith('please review'),
          ).length === 2,
      4000,
      'both arrived',
    )
    const items = srv.core.inbox
      .get(be.agentId)
      .all()
      .filter((i) => /review PR 42/.test(i.envelope.text))
    expect(items.map((i) => i.state)).toEqual(['pending', 'dropped'])
    const ctx = contextOf(await be.hook('PostToolBatch', { prompt_id: 'p1', tool_calls: '[]' }))
    expect(ctx).toContain('Officemates dropped 1 identical repeat from frontend@mac.')
  })

  it('refuses unknown targets and messages to yourself with clear errors', async () => {
    const unknown = await fe.tool('send', { to: 'nobody', text: 'hi' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('No colleague or meeting called nobody')
    const self = await fe.tool('send', { to: 'frontend@mac', text: 'hi' })
    expect(self.isError).toBe(true)
    const badArgs = await fe.tool('send', { to: 'backend' })
    expect(badArgs).toMatchObject({ isError: true })
    expect(badArgs.text).toContain('Invalid arguments for send: text')
    const tooLong = await fe.tool('send', { to: 'backend', text: 'x'.repeat(20_000) })
    expect(tooLong.text).toContain('share long content as an artifact')
    const unknownTool = await fe.tool('teleport')
    expect(unknownTool).toEqual({ text: "Unknown Officemates tool 'teleport'.", isError: true })
  })

  it('sets and clears the status note, visible at the hub', async () => {
    const set = await be.tool('status', { text: 'migrating orders table' })
    expect(set.text).toBe('Status note set: "migrating orders table".')
    await waitFor(
      () => hubCore.db.getAgent(be.agentId)?.status.note === 'migrating orders table',
      4000,
      'note at hub',
    )
    await be.tool('status', { text: '' })
    await waitFor(() => hubCore.db.getAgent(be.agentId)?.status.note === undefined, 4000, 'note cleared')
  })

  it('accepts the legacy tool names', async () => {
    expect((await fe.tool('list_agents')).text).toContain('backend@server')
    expect((await fe.tool('set_status', { text: 'hi' })).text).toContain('Status note set')
  })

  it('operator messages arrive signed by the hub and are handled like a colleague message by default', async () => {
    const id = office.say([be], 'Please pause deploys today.')
    await waitFor(
      () => pendingFor(srv, be).some((i) => i.envelope.from.kind === 'operator'),
      4000,
      'operator msg',
    )
    const r = await be.hook('UserPromptSubmit', { prompt_id: 'op1', prompt: 'ok' })
    // Operator trust is 'peer' unless both the office and this machine say 'user'.
    expect(contextOf(r)).toContain(
      'It was not typed by your user, and this machine treats it like a request from a colleague.',
    )
    expect(contextOf(r)).toContain('from="operator (hub)"')
    expect(r.turn?.peerInfluenced).toBe(true)
    expect((await be.tool('reply', { message_id: id, text: 'paused' })).isError).toBeUndefined()
    expect(office.answersTo(id).map((e) => e.text)).toEqual(['paused'])
  })
})

describe('offline delivery and restarts', () => {
  it('queues for an offline machine, delivers after it comes back, and never duplicates', async () => {
    const hub = await startTestHub()
    const hubCore = hub.handle.core as HubCore
    const work = tempDir('omw-')
    const homeA = await joinHome(hub.handle, 'alpha')
    const homeB = await joinHome(hub.handle, 'beta')
    const a = await startTestDaemon(homeA)
    let b = await startTestDaemon(homeB)
    try {
      await waitConnected(a)
      await waitConnected(b)
      const sender = await FakeMcp.connect(a, { cwd: projectDir(work, 'api') })
      let receiver = await FakeMcp.connect(b, { cwd: projectDir(work, 'web') })
      const receiverId = receiver.agentId
      await waitFor(() => a.core.mirror.agents.get(receiverId)?.online, 4000, 'receiver visible')
      receiver.stop()
      await b.stop()
      await waitFor(() => !a.core.mirror.agents.get(receiverId)?.online, 4000, 'receiver offline')
      const res = await sender.tool('send', { to: 'web', text: 'while you were away' })
      expect(res.text).toContain('They are offline or paused; it will be delivered when they are back.')

      b = await startTestDaemon(homeB)
      await waitConnected(b)
      await waitFor(
        () => b.core.inbox.get(receiverId).pending().length === 1,
        4000,
        'redelivered after reconnect',
      )
      // Restart again before the hand-off: the hub redelivers the unacked message, the inbox dedupes it.
      await b.stop()
      b = await startTestDaemon(homeB)
      await waitConnected(b)
      await sleep(200)
      expect(b.core.inbox.get(receiverId).all()).toHaveLength(1)
      // The same project comes back with the same stable id and gets the message.
      receiver = await FakeMcp.connect(b, { cwd: projectDir(work, 'web') })
      expect(receiver.agentId).toBe(receiverId)
      const ups = await receiver.hook('UserPromptSubmit', { prompt_id: 'x', prompt: 'hi' })
      expect(contextOf(ups)).toContain('while you were away')
      await waitFor(
        () => hubCore.db.listUndelivered(b.handle.deviceId, { onlyUnsent: false }).length === 0,
        4000,
        'acked',
      )
      // A redelivery after the hand-off (lost ack) is re-acked, not shown again.
      await b.stop()
      b = await startTestDaemon(homeB)
      await waitConnected(b)
      receiver.stop()
      receiver = await FakeMcp.connect(b, { cwd: projectDir(work, 'web') })
      expect((await receiver.hook('UserPromptSubmit', { prompt_id: 'y', prompt: 'again' })).stdout).toBe('{}')
      sender.stop()
      receiver.stop()
    } finally {
      await a.stop()
      await b.stop().catch(() => {})
      await hub.stop()
    }
  })
})
