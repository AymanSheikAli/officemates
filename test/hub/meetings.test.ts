import { afterEach, describe, expect, it } from 'vitest'
import { DM_LOOP_PAUSE_MS, LOOP_PAUSE_TEXT } from '../../src/hub/meetings'
import { canonicalJson } from '../../src/shared/canonical'
import { sha256Hex, signBytes, verifyObject } from '../../src/shared/crypto'
import { OfficematesError } from '../../src/shared/errors'
import { newApprovalId } from '../../src/shared/ids'
import {
  type AgentInfo,
  type Approval,
  type ApprovalField,
  type ApprovalRequest,
  type ArtifactMeta,
  artifactSigningPayload,
  type Meeting,
} from '../../src/shared/protocol'
import { api, login, startTestHub, TestDevice, type TestHub, UiClient } from './helpers'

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

const failure = async (p: Promise<unknown>): Promise<OfficematesError> => {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  )
  if (!(e instanceof OfficematesError)) throw new Error(`expected an OfficematesError, got ${String(e)}`)
  return e
}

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

async function startMeeting(dev: TestDevice, by: AgentInfo, invite: AgentInfo[], topic = 'Orders API') {
  const res = await dev.request<{ meeting: Meeting }>({
    t: 'meeting.start',
    by: by.agentId,
    topic,
    agenda: 'Agree on GET /orders/:id',
    invite: invite.map((x) => x.agentId),
  })
  return res.meeting
}

const room = (m: Meeting) => ({ kind: 'room' as const, roomId: m.meetingId })

describe('meeting lifecycle', () => {
  it('starts with invitees as members and invites them with a hub-signed system message', async () => {
    const { a, b, c, fe, be, rv } = await office()
    const meeting = await startMeeting(a, fe, [be, rv])
    expect(meeting).toMatchObject({ topic: 'Orders API', status: 'active', turns: 0, maxTurns: 40 })
    expect(meeting.members.map((m) => m.id).sort()).toEqual([fe.agentId, be.agentId, rv.agentId].sort())
    expect(meeting.deadline - meeting.createdAt).toBe(30 * 60_000)

    await b.frames.wait((f) => f.t === 'meeting.update' && f.meeting.meetingId === meeting.meetingId)
    const invite = await b.waitDeliver((f) => f.envelope.type === 'system')
    expect(invite.envelope.text).toBe(
      `frontend@macbook-pro invited you to meeting 'Orders API' (${meeting.meetingId}). You are in it already. To speak in it, use the send tool with ${meeting.meetingId} as the target.\nAgenda (written by frontend@macbook-pro): Agree on GET /orders/:id`,
    )
    expect(invite.envelope.to).toEqual({ kind: 'agent', agentId: be.agentId })
    expect(invite.envelope.from).toEqual({ kind: 'system' })
    expect(invite.ui).toEqual({ fromLabel: 'officemates', roomTopic: 'Orders API' })
    expect(verifyObject(hub.handle.hubPublicKey, invite.envelope)).toBe(true)
    expect(invite.senderPublicKey).toBeUndefined()
    await c.waitDeliver((f) => f.envelope.type === 'system')
    expect(a.delivered()).toEqual([])
  })

  it('fans room messages out to the other members and counts turns', async () => {
    const { a, b, c, fe, be, rv } = await office()
    const meeting = await startMeeting(a, fe, [be, rv])
    const res = await a.say(fe.agentId, room(meeting), 'Proposal: total + currency')
    expect(res).toMatchObject({ deliveredTo: 2, queued: 0, meeting: { turns: 1 } })
    const atB = await b.waitDeliver((f) => f.envelope.type === 'chat')
    expect(atB.ui).toEqual({ fromLabel: 'frontend@macbook-pro', roomTopic: 'Orders API' })
    await c.waitDeliver((f) => f.envelope.type === 'chat')
    expect(a.delivered()).toEqual([])
  })

  it('handles join, leave and end, and refuses outsiders', async () => {
    const { a, b, c, fe, be, rv } = await office()
    const meeting = await startMeeting(a, fe, [be])
    expect((await failure(c.say(rv.agentId, room(meeting), 'can I?'))).code).toBe('forbidden')
    const joined = await c.request<{ meeting: Meeting }>({
      t: 'meeting.join',
      meetingId: meeting.meetingId,
      agentId: rv.agentId,
    })
    expect(joined.meeting.members.some((m) => m.id === rv.agentId && m.leftAt === undefined)).toBe(true)
    await c.say(rv.agentId, room(meeting), 'joined')
    const left = await b.request<{ meeting: Meeting }>({
      t: 'meeting.leave',
      meetingId: meeting.meetingId,
      agentId: be.agentId,
    })
    expect(left.meeting.members.find((m) => m.id === be.agentId)?.leftAt).toBeDefined()
    await a.say(fe.agentId, room(meeting), 'after backend left')
    await c.waitDeliver((f) => f.envelope.text === 'after backend left')
    expect(b.delivered().some((f) => f.envelope.text === 'after backend left')).toBe(false)

    const ended = await a.request<{ meeting: Meeting }>({
      t: 'meeting.end',
      meetingId: meeting.meetingId,
      by: fe.agentId,
      summary: 'Ship total + currency.',
    })
    expect(ended.meeting).toMatchObject({
      status: 'ended',
      endReason: 'ended',
      summary: 'Ship total + currency.',
    })
    const notice = await c.waitDeliver(
      (f) => f.envelope.type === 'system' && f.envelope.text.includes('ended'),
    )
    expect(notice.envelope.text).toMatch(/Summary \(written by [^)]+\): Ship total \+ currency\./)
    expect((await failure(a.say(fe.agentId, room(meeting), 'late'))).code).toBe('conflict')
    expect(
      (await failure(c.request({ t: 'meeting.join', meetingId: meeting.meetingId, agentId: rv.agentId })))
        .code,
    ).toBe('conflict')
  })

  it('ends the meeting when the last agent leaves', async () => {
    const { a, b, fe, be } = await office()
    const meeting = await startMeeting(a, fe, [be])
    await b.request({ t: 'meeting.leave', meetingId: meeting.meetingId, agentId: be.agentId })
    const res = await a.request<{ meeting: Meeting }>({
      t: 'meeting.leave',
      meetingId: meeting.meetingId,
      agentId: fe.agentId,
    })
    expect(res.meeting).toMatchObject({ status: 'ended', endReason: 'ended' })
  })

  it('rejects unknown invitees and lets the operator speak in and end meetings', async () => {
    const { a, b, fe, be } = await office()
    const bad = await failure(
      a.request({ t: 'meeting.start', by: fe.agentId, topic: 'x', invite: ['a_0000000000000000'] }),
    )
    expect(bad.code).toBe('not_found')
    const meeting = await startMeeting(a, fe, [be])
    const client = await ui()
    client.send({ t: 'operator.say', to: room(meeting), text: 'Please keep it short.' })
    const op = await b.waitDeliver((f) => f.envelope.from.kind === 'operator')
    expect(verifyObject(hub.handle.hubPublicKey, op.envelope)).toBe(true)
    expect(op.ui).toEqual({ fromLabel: 'operator', roomTopic: 'Orders API' })
    await a.waitDeliver((f) => f.envelope.from.kind === 'operator')
    const updated = await client.wait('meeting.update', (f) =>
      f.meeting.members.some((m) => m.kind === 'operator'),
    )
    expect(updated.meeting.turns).toBe(0)

    client.send({ t: 'meeting.end', meetingId: meeting.meetingId })
    const ended = await client.wait('meeting.update', (f) => f.meeting.status === 'ended')
    expect(ended.meeting.endReason).toBe('operator')
    await b.waitDeliver((f) => f.envelope.text.includes('ended by the operator'))
    expect(hub.core.db.listAudit(50).some((r) => r.action === 'meeting.end' && r.actor === 'operator')).toBe(
      true,
    )
  })

  it('exports minutes as markdown', async () => {
    const { a, b, fe, be } = await office()
    const meeting = await startMeeting(a, fe, [be])
    await a.say(fe.agentId, room(meeting), 'Need total and currency')
    await b.say(be.agentId, room(meeting), 'Adding both')
    const cookie = await login(hub)
    const res = await api(hub, `/api/meetings/${meeting.meetingId}/export`, { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(res.text).toContain('# Orders API')
    expect(res.text).toContain('**frontend@macbook-pro**')
    expect(res.text).toContain('> Adding both')
    expect((await api(hub, '/api/meetings/r_00000000000000000000000000/export', { cookie })).status).toBe(404)
    expect((await api(hub, `/api/meetings/${meeting.meetingId}/export`)).status).toBe(401)
  })
})

describe('meeting brakes', () => {
  it('warns at 80 % of the turn limit and ends at the limit', async () => {
    const { a, b, fe, be } = await office()
    hub.core.policy.patch({ meeting: { maxTurns: 5, maxMinutes: 30, idleMinutes: 10 } })
    const meeting = await startMeeting(a, fe, [be])
    expect(meeting.maxTurns).toBe(5)
    const texts = ['schema v1', 'looks fine', 'adding currency', 'pushed v2']
    for (const [i, text] of texts.entries()) {
      const dev = i % 2 === 0 ? a : b
      await dev.say(i % 2 === 0 ? fe.agentId : be.agentId, room(meeting), text)
    }
    const warn = await a.waitDeliver(
      (f) => f.envelope.type === 'system' && f.envelope.text.startsWith('Wrap up'),
    )
    expect(warn.envelope.text).toBe('Wrap up: 1 turn left')
    const last = await a.say(fe.agentId, room(meeting), 'final answer')
    expect(last.meeting).toMatchObject({ status: 'ended', turns: 5 })
    await b.waitDeliver((f) => f.envelope.text === 'final answer')
    await b.waitDeliver((f) => f.envelope.text.includes('turn limit (5)'))
    expect(hub.core.db.getRoom(meeting.meetingId)?.endReason).toBe('max-turns')
  })

  it('ends idle meetings and meetings past their deadline from the ticker', async () => {
    const { a, b, fe, be } = await office()
    hub.core.policy.patch({ meeting: { maxTurns: 40, maxMinutes: 30, idleMinutes: 1 } })
    const idle = await startMeeting(a, fe, [be], 'Idle one')
    hub.core.meetings.checkTimers(Date.now() + 30_000)
    expect(hub.core.db.getRoom(idle.meetingId)?.status).toBe('active')
    hub.core.meetings.checkTimers(Date.now() + 61_000)
    expect(hub.core.db.getRoom(idle.meetingId)).toMatchObject({ status: 'ended', endReason: 'idle' })
    await b.waitDeliver((f) => f.envelope.text.includes('no messages for 1 minutes'))

    const long = await startMeeting(a, fe, [be], 'Long one')
    hub.core.meetings.checkTimers(long.deadline + 1)
    expect(hub.core.db.getRoom(long.meetingId)).toMatchObject({ status: 'ended', endReason: 'max-duration' })
  })

  it('pauses a looping meeting, holds agent chatter, and resumes on the operator', async () => {
    const { a, b, c, fe, be, rv } = await office()
    const meeting = await startMeeting(a, fe, [be, rv])
    const client = await ui()
    await a.say(fe.agentId, room(meeting), 'Thanks backend!')
    await b.say(be.agentId, room(meeting), "You're welcome!")
    const third = await c.say(rv.agentId, room(meeting), 'Great, thanks all 👍')
    expect(third.meeting?.status).toBe('paused')
    const notice = await a.waitDeliver((f) => f.envelope.text === LOOP_PAUSE_TEXT)
    expect(notice.envelope.from.kind).toBe('system')
    await client.wait('toast', (f) => f.level === 'warn' && f.text.includes('loop'))
    await client.wait('meeting.update', (f) => f.meeting.status === 'paused')

    const held = await b.say(be.agentId, room(meeting), 'Actually, one more field: tax')
    expect(held).toMatchObject({ deliveredTo: 0, queued: 2 })
    expect(a.delivered().some((f) => f.envelope.text.includes('tax'))).toBe(false)

    client.send({ t: 'meeting.resume', meetingId: meeting.meetingId })
    await a.waitDeliver((f) => f.envelope.text.includes('tax'))
    await a.waitDeliver((f) => f.envelope.text === 'The operator resumed this meeting.')
    await client.wait('meeting.update', (f) => f.meeting.status === 'active')
  })

  it('only resumes meetings that are paused', async () => {
    const { a, fe, be } = await office()
    const meeting = await startMeeting(a, fe, [be])
    const client = await ui()
    client.send({ t: 'meeting.resume', meetingId: meeting.meetingId })
    await client.wait('toast', (f) => f.level === 'error' && f.text.includes('not paused'))
  })

  it('ends a meeting that keeps looping while paused', async () => {
    const { a, b, fe, be } = await office()
    const meeting = await startMeeting(a, fe, [be])
    await a.say(fe.agentId, room(meeting), 'thanks')
    await b.say(be.agentId, room(meeting), 'thank you')
    expect((await a.say(fe.agentId, room(meeting), 'cheers')).meeting?.status).toBe('paused')
    await b.say(be.agentId, room(meeting), 'ok')
    await a.say(fe.agentId, room(meeting), 'ok')
    const last = await b.say(be.agentId, room(meeting), 'ok 👍')
    expect(last.meeting).toMatchObject({ status: 'ended' })
    expect(hub.core.db.getRoom(meeting.meetingId)?.endReason).toBe('loop')
    // Chatter held during the pause is dropped with the meeting.
    expect(hub.core.db.listUndelivered(a.deviceId, { onlyUnsent: true })).toEqual([])
  })

  it('pauses a looping DM pair and lets it cool down', async () => {
    const { a, b, fe, be } = await office()
    const dm = { kind: 'agent' as const, agentId: be.agentId }
    const back = { kind: 'agent' as const, agentId: fe.agentId }
    await a.say(fe.agentId, dm, 'Thanks!')
    await b.say(be.agentId, back, 'No problem!')
    await a.say(fe.agentId, dm, 'Cheers 👍')
    await b.waitDeliver((f) => f.envelope.text === LOOP_PAUSE_TEXT)
    await a.waitDeliver((f) => f.envelope.text === LOOP_PAUSE_TEXT)
    const held = await b.say(be.agentId, back, 'Anytime!')
    expect(held).toEqual({ deliveredTo: 0, queued: 1 })
    hub.core.meetings.checkTimers(Date.now() + DM_LOOP_PAUSE_MS + 1)
    await a.waitDeliver((f) => f.envelope.text === 'Anytime!')
  })
})

describe('artifacts', () => {
  function putFrame(
    dev: TestDevice,
    by: AgentInfo,
    name: string,
    content: string,
    roomId?: string,
    note?: string,
  ) {
    const payload = artifactSigningPayload({
      by: { kind: 'agent', agentId: by.agentId, deviceId: dev.deviceId },
      name,
      mime: 'application/yaml',
      sha256: sha256Hex(Buffer.from(content, 'utf8')),
      ...(roomId ? { roomId } : {}),
      ...(note ? { note } : {}),
    })
    return {
      t: 'artifact.put' as const,
      by: by.agentId,
      name,
      mime: 'application/yaml',
      content,
      ...(roomId ? { roomId } : {}),
      ...(note ? { note } : {}),
      sig: signBytes(dev.key, canonicalJson(payload)),
    }
  }

  it('stores signed versions and serves them to devices and the operator', async () => {
    const { a, b, c, fe, be, rv } = await office()
    const meeting = await startMeeting(a, fe, [be])
    const client = await ui()
    const v1 = await b.request<{ artifact: ArtifactMeta }>(
      putFrame(b, be, 'orders.openapi.yaml', 'openapi: 3.1.0\n', meeting.meetingId, 'first cut'),
    )
    expect(v1.artifact).toMatchObject({
      name: 'orders.openapi.yaml',
      version: 1,
      size: 15,
      roomId: meeting.meetingId,
      note: 'first cut',
      by: { kind: 'agent', agentId: be.agentId, deviceId: b.deviceId },
    })
    await client.wait('artifact.update', (f) => f.artifact.version === 1)
    const v2 = await b.request<{ artifact: ArtifactMeta }>(
      putFrame(b, be, 'orders.openapi.yaml', 'openapi: 3.1.0\npaths: {}\n'),
    )
    expect(v2.artifact.version).toBe(2)

    const latest = await a.request<{ artifact: ArtifactMeta; content: string }>({
      t: 'artifact.get',
      name: 'orders.openapi.yaml',
    })
    expect(latest.content).toContain('paths')
    const first = await a.request<{ content: string }>({
      t: 'artifact.get',
      name: 'orders.openapi.yaml',
      version: 1,
    })
    expect(first.content).toBe('openapi: 3.1.0\n')
    expect((await failure(a.request({ t: 'artifact.get', name: 'nope.txt' }))).code).toBe('not_found')

    const cookie = await login(hub)
    const rest = await api<{ content: string }>(hub, '/api/artifacts/orders.openapi.yaml?version=1', {
      cookie,
    })
    expect(rest.body.content).toBe('openapi: 3.1.0\n')

    // The room hears about it through an artifact message that references the stored version.
    const ref = {
      name: 'orders.openapi.yaml',
      version: 2,
      mime: 'application/yaml',
      size: v2.artifact.size,
      sha256: v2.artifact.sha256,
    }
    await b.say(be.agentId, room(meeting), 'v2 is up', 'artifact', { artifact: ref })
    const got = await a.waitDeliver((f) => f.envelope.type === 'artifact')
    expect(got.envelope.artifact).toEqual(ref)
    const wrong = await failure(
      b.say(be.agentId, room(meeting), 'bad ref', 'artifact', {
        artifact: { ...ref, sha256: '0'.repeat(64) },
      }),
    )
    expect(wrong.code).toBe('bad_request')
    // Not a member of the meeting.
    expect((await failure(c.request(putFrame(c, rv, 'x.yaml', 'x', meeting.meetingId)))).code).toBe(
      'forbidden',
    )
  })

  it('rejects bad signatures and oversized content', async () => {
    const { b, be } = await office()
    const frame = putFrame(b, be, 'notes.txt', 'hello')
    expect((await failure(b.request({ ...frame, content: 'hello!' }))).code).toBe('forbidden')
    const big = '€'.repeat(400_000)
    expect((await failure(b.request(putFrame(b, be, 'big.txt', big)))).code).toBe('too_large')
  })
})

describe('approvals', () => {
  async function requestApproval(
    dev: TestDevice,
    agent: AgentInfo,
    kind: 'blocking' | 'terminal' = 'blocking',
  ) {
    const res = await dev.request<{ approval: Approval }>({
      t: 'approval.request',
      approval: {
        approvalId: newApprovalId(),
        agentId: agent.agentId,
        kind,
        tool: 'Bash',
        summary: 'ALTER TABLE orders ADD COLUMN currency',
        detail: 'psql -c "ALTER TABLE orders ADD COLUMN currency text"',
        reasons: ['psql with ALTER'],
        expiresAt: Date.now() + 5 * 60_000,
      },
    })
    return res.approval
  }

  it('round-trips an operator decision to the machine that asked', async () => {
    const { b, be } = await office()
    const client = await ui()
    const approval = await requestApproval(b, be)
    expect(approval).toMatchObject({ status: 'pending', deviceId: b.deviceId })
    await client.wait('approval.update', (f) => f.approval.approvalId === approval.approvalId)
    // The page shows the card itself.
    expect(client.frames.items.some((f) => f.t === 'toast')).toBe(false)

    client.send({ t: 'approval.decide', approvalId: approval.approvalId, decision: 'allow' })
    const decision = await b.frames.wait((f) => f.t === 'approval.decision')
    expect(decision).toMatchObject({
      approvalId: approval.approvalId,
      decision: 'allow',
      by: hub.core.identity.operatorId,
    })
    const updated = await client.wait('approval.update', (f) => f.approval.status === 'allowed')
    expect(updated.approval.decidedBy).toBe(hub.core.identity.operatorId)
    expect(hub.core.db.listAudit(50).some((r) => r.action === 'approval.decide')).toBe(true)

    client.send({ t: 'approval.decide', approvalId: approval.approvalId, decision: 'deny' })
    await client.wait('toast', (f) => f.level === 'error' && f.text.includes('already allowed'))

    // A machine that reconnects learns about recent decisions again.
    b.frames.clear()
    await b.disconnect()
    await b.connect()
    await b.frames.wait((f) => f.t === 'approval.decision' && f.approvalId === approval.approvalId)
  })

  it('expires approvals as a denial and supports cancel', async () => {
    const { b, be } = await office()
    const client = await ui()
    const approval = await requestApproval(b, be)
    hub.core.approvals.expire(Date.now() + 5 * 60_000 + 1)
    const decision = await b.frames.wait((f) => f.t === 'approval.decision')
    expect(decision).toMatchObject({ approvalId: approval.approvalId, decision: 'deny', by: 'system' })
    await client.wait('approval.update', (f) => f.approval.status === 'expired')

    const other = await requestApproval(b, be)
    b.send({ t: 'approval.cancel', approvalId: other.approvalId })
    await client.wait(
      'approval.update',
      (f) => f.approval.approvalId === other.approvalId && f.approval.status === 'cancelled',
    )
  })

  it('validates approval requests', async () => {
    const { a, b, fe, be } = await office()
    const base = {
      approvalId: newApprovalId(),
      agentId: be.agentId,
      kind: 'blocking' as const,
      tool: 'Bash',
      summary: 'rm -rf build',
      detail: 'rm -rf build',
      reasons: ['rm -r'],
      expiresAt: Date.now() + 60_000,
    }
    await b.request({ t: 'approval.request', approval: base })
    expect((await failure(b.request({ t: 'approval.request', approval: base }))).code).toBe('conflict')
    const past = { ...base, approvalId: newApprovalId(), expiresAt: Date.now() - 1 }
    expect((await failure(b.request({ t: 'approval.request', approval: past }))).code).toBe('bad_request')
    const foreign = { ...base, approvalId: newApprovalId(), agentId: fe.agentId }
    expect((await failure(b.request({ t: 'approval.request', approval: foreign }))).code).toBe('forbidden')
    const far = { ...base, approvalId: newApprovalId(), expiresAt: Date.now() + 7 * 24 * 60 * 60_000 }
    const clamped = await b.request<{ approval: Approval }>({ t: 'approval.request', approval: far })
    expect(clamped.approval.expiresAt).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60_000)
    expect(a.frames.items.some((f) => f.t === 'approval.decision')).toBe(false)
  })

  const field = (name: string, value: string, extra: Partial<ApprovalField> = {}): ApprovalField => ({
    name,
    value,
    length: value.length,
    truncated: false,
    redacted: false,
    ...extra,
  })
  const request = (agent: AgentInfo, extra: Partial<ApprovalRequest>) => ({
    t: 'approval.request' as const,
    approval: {
      approvalId: newApprovalId(),
      agentId: agent.agentId,
      kind: 'blocking' as const,
      tool: 'Bash',
      summary: 'Run a script',
      detail: '',
      reasons: ['runs a script'],
      expiresAt: Date.now() + 60_000,
      ...extra,
    },
  })

  it('hands the exact fields of a request to the page, and keeps a short copy once it is settled', async () => {
    const { b, be } = await office()
    const client = await ui()
    const script = `set -e\n${'echo line\n'.repeat(900)}`
    const sent = request(be, {
      fields: [field('command', script), field('description', 'Prepare the server')],
      complete: true,
      inputSha256: sha256Hex(script),
      triggeredByLabel: 'frontend@laptop',
    })
    await b.request(sent)
    const { approvalId } = sent.approval
    const shown = await client.wait('approval.update', (f) => f.approval.approvalId === approvalId)
    expect(shown.approval).toMatchObject(sent.approval)
    const fields = async () => {
      const snap = await (await ui()).wait('snapshot')
      return snap.approvals.find((a) => a.approvalId === approvalId)?.fields
    }
    expect(await fields()).toEqual(sent.approval.fields)

    client.send({ t: 'approval.decide', approvalId, decision: 'allow' })
    await client.wait('approval.update', (f) => f.approval.status === 'allowed')
    expect(await fields()).toEqual([
      field('command', script.slice(0, 2000), { length: script.length, truncated: true }),
      field('description', 'Prepare the server'),
    ])
    const decided = hub.core.db.listAudit(50).find((r) => r.action === 'approval.decide')
    expect(decided?.detail).toMatchObject({ inputSha256: sha256Hex(script) })
  })

  it('never allows a request that the office does not have completely', async () => {
    const { b, be } = await office()
    const client = await ui()
    const parts: Partial<ApprovalRequest>[] = [
      { fields: [field('command', 'rm -rf bui', { length: 5000, truncated: true })], complete: false },
      { fields: [field('command', 'curl -H [REDACTED:token]', { redacted: true })], complete: false },
      // Fields were left out.
      { fields: [field('description', 'Clean up')], complete: false },
      // What machines before 0.2 send: JSON that was cut, or with a secret taken out.
      { detail: `{"command": "${'x'.repeat(4000)}`.slice(0, 4000) },
      { detail: '{"command": "curl -H [REDACTED:token]"}' },
    ]
    for (const part of parts) {
      const sent = request(be, part)
      await b.request(sent)
      const { approvalId } = sent.approval
      client.frames.clear()
      client.send({ t: 'approval.decide', approvalId, decision: 'allow' })
      await client.wait('toast', (f) => f.level === 'error' && f.text.includes('does not have all of this'))
      expect(hub.core.db.getApproval(approvalId)?.status).toBe('pending')
      client.send({ t: 'approval.decide', approvalId, decision: 'deny' })
      await client.wait('approval.update', (f) => f.approval.status === 'denied')
    }
    const long = request(be, { fields: Array.from({ length: 5 }, () => field('text', 'x'.repeat(15_000))) })
    expect((await failure(b.request(long))).code).toBe('too_large')
  })

  it('leaves terminal approvals to the terminal', async () => {
    const { b, be } = await office()
    const client = await ui()
    const approval = await requestApproval(b, be, 'terminal')
    client.send({ t: 'approval.decide', approvalId: approval.approvalId, decision: 'allow' })
    await client.wait('toast', (f) => f.level === 'error' && f.text.includes('terminal'))
    expect(hub.core.db.getApproval(approval.approvalId)?.status).toBe('pending')
  })
})
