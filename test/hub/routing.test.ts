import { afterEach, describe, expect, it } from 'vitest'
import { verifyObject } from '../../src/shared/crypto'
import { OfficematesError } from '../../src/shared/errors'
import { newAgentId } from '../../src/shared/ids'
import type { AgentInfo, Envelope } from '../../src/shared/protocol'
import { authedRawSocket, type SendOk, startTestHub, TestDevice, type TestHub, waitFor } from './helpers'

let hub: TestHub
const devices: TestDevice[] = []

afterEach(async () => {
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
  devices.push(a, b)
  const fe = await a.addAgent('frontend', { role: 'Owns the web app' })
  const be = await b.addAgent('backend')
  return { a, b, fe, be }
}

const failure = async (p: Promise<unknown>): Promise<OfficematesError> => {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  )
  if (!(e instanceof OfficematesError)) throw new Error(`expected an OfficematesError, got ${String(e)}`)
  return e
}

const to = (agent: AgentInfo) => ({ kind: 'agent' as const, agentId: agent.agentId })

describe('agent directory', () => {
  it('assigns stable seats per machine and tells everyone', async () => {
    const { a, b, fe } = await office()
    expect(fe).toMatchObject({ name: 'frontend', handle: 'frontend@macbook-pro', seat: 0, online: true })
    expect(fe.level).toBe('collaborate')
    const designer = await a.addAgent('designer')
    expect(designer.seat).toBe(1)
    await b.frames.wait((f) => f.t === 'agent.update' && f.agent.agentId === designer.agentId)

    const again = await a.request<{ agent: AgentInfo }>({
      t: 'agent.upsert',
      agent: {
        agentId: fe.agentId,
        name: 'frontend',
        vendor: 'claude-code',
        mode: 'interactive',
        model: 'opus',
        capabilities: { tools: true },
      },
    })
    expect(again.agent.seat).toBe(0)
    expect(again.agent.model).toBe('opus')
  })

  it('suffixes a clashing name instead of failing', async () => {
    const { a } = await office()
    const twin = await a.addAgent('frontend')
    expect(twin.name).toBe('frontend-2')
    expect(twin.handle).toBe('frontend-2@macbook-pro')
  })

  it("refuses to touch another machine's agents", async () => {
    const { b, fe } = await office()
    const e = await failure(
      b.request({
        t: 'agent.upsert',
        agent: {
          agentId: fe.agentId,
          name: 'evil',
          vendor: 'other',
          mode: 'interactive',
          capabilities: { tools: true },
        },
      }),
    )
    expect(e.code).toBe('forbidden')
    expect((await failure(b.request({ t: 'agent.remove', agentId: fe.agentId }))).code).toBe('forbidden')
  })

  it('broadcasts status and presence', async () => {
    const { a, b, fe } = await office()
    const status = {
      state: 'working' as const,
      activity: { kind: 'bash' as const, label: 'npm test' },
      since: Date.now(),
    }
    a.send({ t: 'agent.status', agentId: fe.agentId, status })
    const seen = await b.frames.wait((f) => f.t === 'agent.status' && f.agentId === fe.agentId)
    expect(seen).toMatchObject({ status })

    await a.request({ t: 'agent.remove', agentId: fe.agentId })
    await b.frames.wait((f) => f.t === 'agent.update' && f.agent.agentId === fe.agentId && !f.agent.online)
    // Removed agents keep their desk and stay addressable; messages queue for them.
    const back = await a.addAgent('frontend', { agentId: fe.agentId })
    expect(back.seat).toBe(fe.seat)
    expect(back.online).toBe(true)
  })

  it('treats an offline status as leaving and any other status as presence', async () => {
    const { a, b, fe } = await office()
    a.send({ t: 'agent.status', agentId: fe.agentId, status: { state: 'offline', since: Date.now() } })
    await b.frames.wait((f) => f.t === 'agent.update' && f.agent.agentId === fe.agentId && !f.agent.online)
    a.send({ t: 'agent.status', agentId: fe.agentId, status: { state: 'idle', since: Date.now() } })
    await b.frames.wait((f) => f.t === 'agent.update' && f.agent.agentId === fe.agentId && f.agent.online)
  })

  it('marks agents offline when their machine drops, and back on re-register', async () => {
    const { a, b, fe } = await office()
    await a.disconnect()
    await b.frames.wait((f) => f.t === 'agent.update' && f.agent.agentId === fe.agentId && !f.agent.online)
    await b.frames.wait((f) => f.t === 'peers' && f.peers.some((p) => p.deviceId === a.deviceId && !p.online))
    await a.connect()
    expect(a.welcome?.agents.find((x) => x.agentId === fe.agentId)?.online).toBe(false)
  })
})

describe('direct messages', () => {
  it('delivers signed envelopes with the sender key for pinning', async () => {
    const { a, b, fe, be } = await office()
    const res = await a.say(fe.agentId, to(be), 'Need total, currency, items[] on GET /orders/:id')
    expect(res).toEqual({ deliveredTo: 1, queued: 0 })
    const d = await b.waitDeliver()
    expect(d.ui).toEqual({ fromLabel: 'frontend@macbook-pro' })
    expect(d.senderPublicKey).toBe(a.publicKey)
    expect(verifyObject(a.publicKey, d.envelope)).toBe(true)
    expect(a.delivered()).toEqual([])
  })

  it('routes ask and answer through replyTo', async () => {
    const { a, b, fe, be } = await office()
    const ask = a.envelope(fe.agentId, to(be), 'Which fields?', 'ask')
    await a.sendEnvelope(ask)
    await b.waitDeliver((f) => f.envelope.id === ask.id)
    await b.say(be.agentId, to(fe), 'total, currency, items[]', 'answer', { replyTo: ask.id })
    const answer = await a.waitDeliver((f) => f.envelope.type === 'answer')
    expect(answer.envelope.replyTo).toBe(ask.id)

    expect((await failure(b.say(be.agentId, to(fe), 'x', 'answer'))).code).toBe('bad_request')
    expect(
      (await failure(b.say(be.agentId, to(fe), 'x', 'answer', { replyTo: 'm_00000000000000000000000000' })))
        .code,
    ).toBe('not_found')
    const c = await TestDevice.online(hub, 'ci-runner')
    devices.push(c)
    const reviewer = await c.addAgent('reviewer')
    const sneaky = await failure(c.say(reviewer.agentId, to(fe), 'me too', 'answer', { replyTo: ask.id }))
    expect(sneaky.code).toBe('forbidden')
  })

  it('rejects bad targets and impersonation', async () => {
    const { a, b, fe, be } = await office()
    expect((await failure(a.say(fe.agentId, to(fe), 'me'))).code).toBe('bad_request')
    expect((await failure(a.say(fe.agentId, { kind: 'agent', agentId: newAgentId() }, 'x'))).code).toBe(
      'not_found',
    )
    expect(
      (await failure(a.say(fe.agentId, { kind: 'room', roomId: 'r_00000000000000000000000000' }, 'x'))).code,
    ).toBe('not_found')
    // Device A signing as B's agent.
    expect((await failure(a.say(be.agentId, to(fe), 'spoof'))).code).toBe('forbidden')
    // Claiming to be device B.
    const spoofed = a.envelope(fe.agentId, to(be), 'spoof')
    const forged: Envelope = {
      ...spoofed,
      from: { kind: 'agent', agentId: fe.agentId, deviceId: b.deviceId },
    }
    expect((await failure(a.sendEnvelope(forged))).code).toBe('forbidden')
    expect((await failure(a.say(fe.agentId, to(be), 'hub notice', 'system'))).code).toBe('forbidden')
    expect((await failure(a.say(fe.agentId, to(be), 'file', 'artifact'))).code).toBe('bad_request')
  })

  it('rejects tampered, replayed, stale and malformed envelopes', async () => {
    const { a, b, fe, be } = await office()
    const env = a.envelope(fe.agentId, to(be), 'original')
    expect((await failure(a.sendEnvelope({ ...env, text: 'tampered' }))).code).toBe('forbidden')
    await a.sendEnvelope(env)
    const replay = await failure(a.sendEnvelope(env))
    expect(replay.code).toBe('conflict')
    expect(replay.message).toMatch(/replay/)
    const stale = a.envelope(fe.agentId, to(be), 'old', 'chat', { ts: Date.now() - 11 * 60_000 })
    expect((await failure(a.sendEnvelope(stale))).code).toBe('bad_request')
    const { sig: _sig, ...unsigned } = a.envelope(fe.agentId, to(be), 'no sig')
    expect((await failure(a.request({ t: 'msg.send', envelope: unsigned as Envelope }))).code).toBe(
      'bad_request',
    )
    expect(b.delivered().map((d) => d.envelope.text)).toEqual(['original'])
  })
})

describe('offline delivery', () => {
  it('stores messages for an offline machine and replays them on reconnect until acked', async () => {
    const { a, b, fe, be } = await office()
    await b.disconnect()
    const res = await a.say(fe.agentId, to(be), 'while you were out')
    expect(res).toEqual({ deliveredTo: 0, queued: 1 })

    await b.connect()
    const d = await b.waitDeliver((f) => f.envelope.text === 'while you were out')
    // Not acked: it comes again on the next connection.
    await b.disconnect()
    b.frames.clear()
    await b.connect()
    await b.waitDeliver((f) => f.envelope.id === d.envelope.id)
    b.ack([d.envelope.id])
    await waitFor(
      () => hub.core.db.listUndelivered(b.deviceId, { onlyUnsent: false }).length === 0,
      3000,
      'ack stored',
    )
    await b.disconnect()
    b.frames.clear()
    await b.connect()
    await a.say(fe.agentId, to(be), 'marker')
    await b.waitDeliver((f) => f.envelope.text === 'marker')
    expect(b.delivered().map((x) => x.envelope.text)).toEqual(['marker'])
  })
})

describe('operator direct messages', () => {
  it('queues operator messages for an offline machine', async () => {
    const { b, be } = await office()
    await b.disconnect()
    hub.core.messaging.operatorSay(to(be), 'read this when you are back', Date.now())
    await b.connect()
    const d = await b.waitDeliver((f) => f.envelope.text === 'read this when you are back')
    expect(d.envelope.from.kind).toBe('operator')
    expect(verifyObject(hub.handle.hubPublicKey, d.envelope)).toBe(true)
  })
})

describe('rate limit and pause', () => {
  it('throttles a device that floods frames', async () => {
    const { a } = await office()
    await a.disconnect()
    const { ws, log } = await authedRawSocket(hub, a)
    for (let i = 0; i < 400; i++) ws.send('{"t":"ping"}')
    const err = await log.wait((f) => f.t === 'error' && f.code === 'rate_limited')
    expect(err.retryAfterMs).toBeGreaterThan(0)
    const pongs = log.items.filter((f) => f.t === 'pong').length
    expect(pongs).toBeLessThan(400)
    ws.close()
  })

  it('rate limits each agent per policy', async () => {
    const { a, fe, be } = await office()
    hub.core.policy.patch({ rate: { perAgentPerMinute: 3 } })
    for (let i = 0; i < 3; i++) await a.say(fe.agentId, to(be), `m${i}`)
    const e = await failure(a.say(fe.agentId, to(be), 'one too many'))
    expect(e.code).toBe('rate_limited')
    expect(e.details?.retryAfterMs).toBeGreaterThan(0)
  })

  it('holds every message while paused, the operator’s too, and flushes on resume', async () => {
    const { a, b, fe, be } = await office()
    hub.core.policy.setPaused(true, Date.now())
    await b.frames.wait((f) => f.t === 'control' && f.action === 'pause')
    await b.frames.wait((f) => f.t === 'policy' && f.policy.paused)
    const held: SendOk = await a.say(fe.agentId, to(be), 'held back')
    expect(held).toEqual({ deliveredTo: 0, queued: 1 })

    // a stolen operator session must not steer agents through a pause.
    hub.core.messaging.operatorSay(to(be), 'operator waits too', Date.now())
    await new Promise((r) => setTimeout(r, 100))
    expect(b.delivered().some((f) => f.envelope.from.kind === 'operator')).toBe(false)
    expect(b.delivered().some((f) => f.envelope.text === 'held back')).toBe(false)
    // Nor do they count as stalled while the pause holds them on purpose.
    expect(hub.core.db.markStalledDeliveries(Date.now() + 60 * 60_000, Date.now(), true)).toEqual([])

    // A machine reconnecting during the pause does not get the held messages either.
    await b.disconnect()
    await b.connect()
    expect(b.delivered().some((f) => f.envelope.text === 'held back')).toBe(false)
    expect(b.delivered().some((f) => f.envelope.from.kind === 'operator')).toBe(false)

    hub.core.policy.setPaused(false, Date.now())
    await b.frames.wait((f) => f.t === 'control' && f.action === 'resume')
    await b.waitDeliver((f) => f.envelope.text === 'held back')
    const op = await b.waitDeliver((f) => f.envelope.from.kind === 'operator')
    expect(op.ui.fromLabel).toBe('operator')
    expect(verifyObject(hub.handle.hubPublicKey, op.envelope)).toBe(true)
    const actions = hub.core.db.listAudit(50).map((r) => r.action)
    expect(actions).toEqual(expect.arrayContaining(['hub.pause', 'hub.resume']))
  })

  it('counts usage into today’s token stats', async () => {
    const { a, fe } = await office()
    a.send({
      t: 'usage',
      agentId: fe.agentId,
      delta: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5 },
    })
    await waitFor(() => hub.core.stats(Date.now()).tokensToday === 165, 3000, 'usage stats')
    expect(hub.core.stats(Date.now())).toMatchObject({ machinesOnline: 2, agentsOnline: 2 })
  })
})
