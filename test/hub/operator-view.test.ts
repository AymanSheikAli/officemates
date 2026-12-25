import { afterEach, describe, expect, it } from 'vitest'
import { approvalResolution } from '../../src/hub/db'
import { STALL_MS } from '../../src/hub/delivery'
import { newApprovalId } from '../../src/shared/ids'
import type { AgentInfo, Approval, UiMessage } from '../../src/shared/protocol'
import { login, startTestHub, TestDevice, type TestHub, UiClient, waitFor } from './helpers'

// What browsers are told about the office: the delivery state of each message, stalled-delivery toasts, the
// room of agent-addressed notices, per-agent token counters and how each approval ended.

let hub: TestHub
const devices: TestDevice[] = []
const uis: UiClient[] = []

afterEach(async () => {
  for (const u of uis.splice(0)) {
    expect(u.invalid).toEqual([])
    u.close()
  }
  for (const d of devices.splice(0)) {
    expect(d.invalidFrames).toEqual([])
    await d.disconnect()
  }
  await hub?.stop()
})

async function office() {
  hub = await startTestHub()
  const a = await TestDevice.online(hub, 'macbook-pro')
  const b = await TestDevice.online(hub, 'frankfurt-api')
  const c = await TestDevice.online(hub, 'ci-runner')
  devices.push(a, b, c)
  const fe = await a.addAgent('frontend')
  const be = await b.addAgent('backend')
  const rv = await c.addAgent('reviewer')
  return { a, b, c, fe, be, rv }
}

async function ui(): Promise<UiClient> {
  const client = await UiClient.connect(hub, await login(hub))
  uis.push(client)
  await client.wait('snapshot')
  return client
}

const to = (agent: AgentInfo) => ({ kind: 'agent' as const, agentId: agent.agentId })
const snapshotMessage = (id: string): UiMessage | undefined => {
  const snap = hub.core.snapshot()
  if (snap.t !== 'snapshot') throw new Error('not a snapshot')
  return snap.messages.find((m) => m.id === id)
}

describe('delivery status', () => {
  it('reports queued, delivered and acked in message frames and snapshots', async () => {
    const { a, b, fe, be } = await office()
    const client = await ui()

    const sent = a.envelope(fe.agentId, to(be), 'are you there?')
    await a.sendEnvelope(sent)
    const live = await client.wait('message', (f) => f.message.id === sent.id)
    expect(live.message.delivery).toEqual({ state: 'delivered', recipients: 1, delivered: 1, acked: 0 })
    b.ack([sent.id])
    await waitFor(() => snapshotMessage(sent.id)?.delivery?.state === 'acked', 3000, 'acked')
    expect(snapshotMessage(sent.id)?.delivery).toEqual({
      state: 'acked',
      recipients: 1,
      delivered: 1,
      acked: 1,
    })

    await b.disconnect()
    const queued = a.envelope(fe.agentId, to(be), 'while you were out')
    await a.sendEnvelope(queued)
    const q = await client.wait('message', (f) => f.message.id === queued.id)
    expect(q.message.delivery).toEqual({ state: 'queued', recipients: 1, delivered: 0, acked: 0 })
    await b.connect()
    await b.waitDeliver((f) => f.envelope.id === queued.id)
    expect(snapshotMessage(queued.id)?.delivery?.state).toBe('delivered')
  })

  it('counts each recipient of a meeting message and reports the least advanced one', async () => {
    const { a, b, c, fe, be, rv } = await office()
    const res = await a.request<{ meeting: { meetingId: string } }>({
      t: 'meeting.start',
      by: fe.agentId,
      topic: 'Orders API',
      invite: [be.agentId, rv.agentId],
    })
    await c.disconnect()
    const msg = a.envelope(fe.agentId, { kind: 'room', roomId: res.meeting.meetingId }, 'kickoff')
    await a.sendEnvelope(msg)
    expect(snapshotMessage(msg.id)?.delivery).toEqual({
      state: 'queued',
      recipients: 2,
      delivered: 1,
      acked: 0,
    })
    b.ack([msg.id])
    await waitFor(() => snapshotMessage(msg.id)?.delivery?.acked === 1, 3000, 'one ack')
    expect(snapshotMessage(msg.id)?.delivery?.state).toBe('queued')
  })

  it('pushes live updates to every browser', async () => {
    const { a, b, fe, be } = await office()
    const browsers = [await ui(), await ui()]
    await b.disconnect()
    const msg = a.envelope(fe.agentId, to(be), 'ping')
    await a.sendEnvelope(msg)
    await b.connect()
    for (const browser of browsers) {
      const pushed = await browser.wait('message.delivery', (f) => f.id === msg.id)
      expect(pushed.delivery).toEqual({ state: 'delivered', recipients: 1, delivered: 1, acked: 0 })
      // Only the operator's own messages list who has them.
      expect(pushed.recipients).toBeUndefined()
    }
    b.ack([msg.id])
    for (const browser of browsers) {
      await browser.wait('message.delivery', (f) => f.id === msg.id && f.delivery.state === 'acked')
    }
  })
})

describe('stalled deliveries', () => {
  it('toasts once when a message waits more than 5 minutes, with the likely reason', async () => {
    const { a, b, fe, be } = await office()
    const client = await ui()
    await b.disconnect()
    const msg = a.envelope(fe.agentId, to(be), 'are you there?')
    await a.sendEnvelope(msg)

    hub.core.delivery.checkStalled(Date.now() + STALL_MS - 5_000)
    expect(client.frames.find((f) => f.t === 'toast' && f.text.includes('Undelivered'))).toBeUndefined()

    hub.core.delivery.checkStalled(Date.now() + STALL_MS + 1_000)
    const toast = await client.wait('toast', (f) => f.text.includes('Undelivered'))
    expect(toast.level).toBe('warn')
    expect(toast.text).toBe(
      'Undelivered for more than 5 minutes: 1 message to backend@frankfurt-api (frankfurt-api is offline).',
    )
    expect(snapshotMessage(msg.id)?.delivery).toMatchObject({ state: 'queued', stalled: true })

    client.frames.clear()
    hub.core.delivery.checkStalled(Date.now() + 2 * STALL_MS)
    await new Promise((r) => setTimeout(r, 100))
    expect(client.frames.find((f) => f.t === 'toast')).toBeUndefined()

    // Delivered later: the stall mark stays in the history, the state moves on.
    await b.connect()
    await b.waitDeliver((f) => f.envelope.id === msg.id)
    b.ack([msg.id])
    await waitFor(() => snapshotMessage(msg.id)?.delivery?.state === 'acked', 3000, 'acked')
    expect(snapshotMessage(msg.id)?.delivery?.stalled).toBeUndefined()
  })

  it('says when a machine has the message but its agent has not taken it', async () => {
    const { a, b, fe, be } = await office()
    const client = await ui()
    const msg = a.envelope(fe.agentId, to(be), 'please review')
    await a.sendEnvelope(msg)
    await b.waitDeliver((f) => f.envelope.id === msg.id)
    hub.core.delivery.checkStalled(Date.now() + STALL_MS + 1_000)
    const toast = await client.wait('toast', (f) => f.text.includes('Undelivered'))
    expect(toast.text).toContain('1 message to backend@frankfurt-api (not picked up yet)')
  })

  it('leaves messages a pause holds on purpose alone', async () => {
    const { a, fe, be } = await office()
    const client = await ui()
    hub.core.policy.setPaused(true, Date.now())
    const msg = a.envelope(fe.agentId, to(be), 'held back')
    await a.sendEnvelope(msg)
    hub.core.delivery.checkStalled(Date.now() + STALL_MS + 1_000)
    await new Promise((r) => setTimeout(r, 100))
    expect(client.frames.find((f) => f.t === 'toast' && f.text.includes('Undelivered'))).toBeUndefined()
    expect(snapshotMessage(msg.id)?.delivery?.stalled).toBeUndefined()
  })
})

describe('agent-addressed notices', () => {
  it('carry the room they are about', async () => {
    const { a, fe, be } = await office()
    const client = await ui()
    const res = await a.request<{ meeting: { meetingId: string } }>({
      t: 'meeting.start',
      by: fe.agentId,
      topic: 'Orders API',
      invite: [be.agentId],
    })
    const invite = await client.wait(
      'message',
      (f) => f.message.type === 'system' && f.message.to.kind === 'agent',
    )
    expect(invite.message.roomId).toBe(res.meeting.meetingId)
    expect(snapshotMessage(invite.message.id)?.roomId).toBe(res.meeting.meetingId)
    // Agent messages keep their shape.
    const dm = a.envelope(fe.agentId, to(be), 'see you there')
    await a.sendEnvelope(dm)
    const live = await client.wait('message', (f) => f.message.id === dm.id)
    expect(live.message.roomId).toBeUndefined()
  })
})

describe('per-agent usage', () => {
  it('shows today’s tokens to operators only', async () => {
    const { a, b, fe, be } = await office()
    const client = await ui()
    a.send({
      t: 'usage',
      agentId: fe.agentId,
      delta: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5 },
    })
    const update = await client.wait('agent.update', (f) => f.agent.agentId === fe.agentId && !!f.agent.usage)
    expect(update.agent.usage).toMatchObject({
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      tokens: 165,
    })
    expect(update.agent.usage?.day).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    a.send({ t: 'usage', agentId: fe.agentId, delta: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })
    await client.wait('agent.update', (f) => f.agent.usage?.tokens === 167)

    // A status change re-sends the agent; the counters stay on the operator's copy.
    a.send({ t: 'agent.status', agentId: fe.agentId, status: { state: 'offline', since: Date.now() } })
    const offline = await client.wait(
      'agent.update',
      (f) => f.agent.agentId === fe.agentId && !f.agent.online,
    )
    expect(offline.agent.usage?.tokens).toBe(167)
    const snap = hub.core.snapshot()
    if (snap.t !== 'snapshot') throw new Error('not a snapshot')
    expect(snap.agents.find((x) => x.agentId === fe.agentId)?.usage?.tokens).toBe(167)
    expect(snap.agents.find((x) => x.agentId === be.agentId)?.usage).toBeUndefined()
    // Machines never get the counters.
    await b.frames.wait((f) => f.t === 'agent.update' && f.agent.agentId === fe.agentId && !f.agent.online)
    for (const f of b.frames.items) if (f.t === 'agent.update') expect(f.agent.usage).toBeUndefined()
  })
})

describe('approval resolutions', () => {
  async function request(
    dev: TestDevice,
    agent: AgentInfo,
    kind: 'blocking' | 'terminal' | 'in window' = 'blocking',
  ) {
    const res = await dev.request<{ approval: Approval }>({
      t: 'approval.request',
      approval: {
        approvalId: newApprovalId(),
        agentId: agent.agentId,
        ...(kind === 'in window' ? { kind: 'blocking', inWindow: true } : { kind }),
        tool: 'Bash',
        summary: 'rm -rf build',
        detail: 'rm -rf build',
        reasons: ['deletes files'],
        expiresAt: Date.now() + 5 * 60_000,
      },
    })
    expect(res.approval.resolution).toBeUndefined()
    return res.approval
  }

  it('says how each approval ended', async () => {
    const { b, be } = await office()
    const client = await ui()
    const settled = (id: string) =>
      client.wait('approval.update', (f) => f.approval.approvalId === id && f.approval.status !== 'pending')

    const allowed = await request(b, be)
    client.send({ t: 'approval.decide', approvalId: allowed.approvalId, decision: 'allow' })
    expect((await settled(allowed.approvalId)).approval.resolution).toBe('allowed by operator')

    const denied = await request(b, be)
    client.send({ t: 'approval.decide', approvalId: denied.approvalId, decision: 'deny' })
    expect((await settled(denied.approvalId)).approval.resolution).toBe('denied by operator')

    const terminal = await request(b, be, 'terminal')
    b.send({ t: 'approval.cancel', approvalId: terminal.approvalId })
    expect((await settled(terminal.approvalId)).approval.resolution).toBe('answered in terminal')

    const inWindow = await request(b, be, 'in window')
    b.send({ t: 'approval.cancel', approvalId: inWindow.approvalId })
    expect((await settled(inWindow.approvalId)).approval.resolution).toBe('answered in terminal')

    const withdrawn = await request(b, be)
    b.send({ t: 'approval.cancel', approvalId: withdrawn.approvalId })
    expect((await settled(withdrawn.approvalId)).approval.resolution).toBe('withdrawn by agent')

    const expired = await request(b, be)
    hub.core.approvals.expire(Date.now() + 5 * 60_000 + 1)
    expect((await settled(expired.approvalId)).approval.resolution).toBe('expired')

    const open = await request(b, be)
    hub.handle.revokeDevice(b.deviceId)
    expect((await settled(open.approvalId)).approval.resolution).toBe('machine revoked')

    const snap = hub.core.snapshot()
    if (snap.t !== 'snapshot') throw new Error('not a snapshot')
    expect(snap.approvals.map((x) => x.resolution)).toEqual([
      'allowed by operator',
      'denied by operator',
      'answered in terminal',
      'answered in terminal',
      'withdrawn by agent',
      'expired',
      'machine revoked',
    ])
  })

  it('takes the word of a machine that comes back for what still waits there', async () => {
    const { a, b, fe, be } = await office()
    const [kept, lost, elsewhere] = [
      await request(b, be, 'in window'),
      await request(b, be, 'in window'),
      await request(a, fe),
    ]
    const status = (x: Approval) => hub.core.db.getApproval(x.approvalId)?.status
    b.send({ t: 'approval.waiting', ids: [kept.approvalId, elsewhere.approvalId] })
    await waitFor(() => status(lost) === 'cancelled', 4000, 'the lost one to end')
    expect(hub.core.db.getApproval(lost.approvalId)?.resolution).toBe('withdrawn by agent')
    expect(status(kept)).toBe('pending')
    expect(status(elsewhere)).toBe('pending')
  })

  it('repeats a decision to a machine that was away for hours, if it still waits for it', async () => {
    const { b, be } = await office()
    const [waits, over] = [await request(b, be, 'in window'), await request(b, be, 'in window')]
    await b.disconnect()
    const hoursAgo = Date.now() - 5 * 60 * 60_000
    for (const x of [waits, over]) hub.core.approvals.decide(x.approvalId, 'allow', hoursAgo)
    const seen = b.frames.items.length
    await b.connect()
    b.send({ t: 'approval.waiting', ids: [waits.approvalId] })
    await b.frames.wait((f) => f.t === 'approval.decision' && f.approvalId === waits.approvalId)
    const decisions = b.frames.items.slice(seen).filter((f) => f.t === 'approval.decision')
    expect(decisions).toEqual([
      expect.objectContaining({ approvalId: waits.approvalId, decision: 'allow', by: expect.any(String) }),
    ])
  })

  it('leaves pending approvals without one', () => {
    expect(approvalResolution({ kind: 'blocking', status: 'pending' })).toBeUndefined()
    expect(approvalResolution({ kind: 'terminal', status: 'expired', decidedBy: 'system' })).toBe('expired')
  })
})
