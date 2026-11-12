import { describe, expect, it } from 'vitest'
import { HubToUiFrameSchema, UiToHubFrameSchema } from '../../src/shared/protocol'
import { CROWD_RESTORE, FIXTURE_EPOCH, FixtureHub, LOOP, type TimedFrame } from '../../web/src/dev/fixture'
import { applyFrame, initialState, type OfficeState } from '../../web/src/state/reducer'
import { counters, liveMeetings, pendingApprovals } from '../../web/src/state/selectors'

function run(hub: FixtureHub, until: number, step = 0.25): TimedFrame[] {
  const out: TimedFrame[] = []
  for (let t = 0; t <= until; t += step) out.push(...hub.advance(t))
  return out
}

function stateAt(until: number): { state: OfficeState; frames: TimedFrame[]; hub: FixtureHub } {
  const hub = new FixtureHub()
  const frames = run(hub, until)
  let state = initialState()
  for (const f of frames) state = applyFrame(state, f.frame, hub.wall(f.t))
  return { state, frames, hub }
}

describe('fixture hub', () => {
  it('emits only frames the real UI schema accepts, over several loops', () => {
    const { frames } = stateAt(LOOP * 3 + 5)
    expect(frames.length).toBeGreaterThan(200)
    for (const f of frames) {
      const r = HubToUiFrameSchema.safeParse(f.frame)
      if (!r.success) throw new Error(`${f.frame.t} at ${f.t}: ${JSON.stringify(r.error.issues.slice(0, 2))}`)
    }
  })

  it('starts with a snapshot and keeps time order', () => {
    const { frames } = stateAt(LOOP + 2)
    expect(frames[0]?.frame.t).toBe('snapshot')
    for (let i = 1; i < frames.length; i++) expect(frames[i]!.t).toBeGreaterThanOrEqual(frames[i - 1]!.t)
  })

  it('is deterministic', () => {
    const a = stateAt(30).frames.map((f) => JSON.stringify(f))
    const b = stateAt(30).frames.map((f) => JSON.stringify(f))
    expect(a).toEqual(b)
  })

  it('tells the story: arrival, DM, meeting, approval, artifact, meeting end', () => {
    const at = (t: number) => stateAt(t).state
    const s0 = at(0.5)
    expect(s0.ready).toBe(true)
    expect(s0.demo).toBe(true)
    expect(counters(s0).agentsOnline).toBe(4)
    const s3 = at(3)
    expect(counters(s3).agentsOnline).toBe(5)
    const s10 = at(10)
    expect(s10.messages.some((m) => m.type === 'ask')).toBe(true)
    expect(s10.messages.some((m) => m.type === 'answer')).toBe(true)
    const s20 = at(20)
    expect(liveMeetings(s20).map((m) => m.topic)).toEqual(['Orders API'])
    const s24 = at(24)
    const pend = pendingApprovals(s24)
    expect(pend).toHaveLength(1)
    expect(pend[0]?.detail).toContain('ALTER TABLE orders')
    const s28 = at(28)
    expect(s28.artifacts.some((a) => a.name === 'orders.openapi.yaml' && a.version === 2)).toBe(true)
    expect(pendingApprovals(s28)).toHaveLength(0)
    const s35 = at(35)
    expect(liveMeetings(s35)).toHaveLength(0)
    const s47 = at(47)
    expect(counters(s47).agentsOnline).toBe(4)
  })

  it('answers operator frames: approving early wins over the scripted auto-approve', () => {
    const hub = new FixtureHub()
    run(hub, 22)
    let state = initialState()
    const frames = run(new FixtureHub(), 22)
    for (const f of frames) state = applyFrame(state, f.frame, FIXTURE_EPOCH)
    const approval = pendingApprovals(state)[0]
    expect(approval).toBeDefined()
    const decide = UiToHubFrameSchema.parse({
      t: 'approval.decide',
      approvalId: approval!.approvalId,
      decision: 'deny',
    })
    const out = hub.handle(decide, 22.1)
    const upd = out.find((f) => f.frame.t === 'approval.update')
    expect(upd && upd.frame.t === 'approval.update' && upd.frame.approval.status).toBe('denied')
    const later = run(hub, 30).filter((f) => f.frame.t === 'approval.update')
    expect(later).toHaveLength(0)
  })

  it('echoes operator messages and serves REST mocks', () => {
    const hub = new FixtureHub()
    run(hub, 14)
    let state = initialState()
    for (const f of run(new FixtureHub(), 14)) state = applyFrame(state, f.frame, FIXTURE_EPOCH)
    const meeting = liveMeetings(state)[0]!
    const out = hub.handle(
      { t: 'operator.say', to: { kind: 'room', roomId: meeting.meetingId }, text: 'hello room' },
      14.2,
    )
    expect(out.some((f) => f.frame.t === 'message' && f.frame.message.text === 'hello room')).toBe(true)
    expect(hub.rest('GET', '/api/session', null, 14.3).body).toMatchObject({
      authenticated: true,
      demo: true,
    })
    const inv = hub.rest('POST', '/api/invites', { ttlMinutes: 15 }, 14.3).body as { joinCommand: string }
    expect(inv.joinCommand).toMatch(/^officemates join /)
    const art = hub.rest('GET', '/api/artifacts/tokens.css', null, 14.3)
    expect(art.status).toBe(200)
    expect(hub.rest('GET', `/api/meetings/${meeting.meetingId}/export`, null, 14.3).text).toContain(
      '# Orders API',
    )
  })

  it('plays a busy hub for layout checks: 8 machines, 30 agents, 5 meetings, 3 decisions at once', () => {
    const hub = new FixtureHub(FIXTURE_EPOCH, 'crowd')
    const frames = run(hub, 30)
    for (const f of frames) {
      const r = HubToUiFrameSchema.safeParse(f.frame)
      if (!r.success) throw new Error(`${f.frame.t} at ${f.t}: ${JSON.stringify(r.error.issues.slice(0, 2))}`)
    }
    let state = initialState()
    for (const f of frames) state = applyFrame(state, f.frame, hub.wall(f.t))
    const c = counters(state)
    expect(c.machinesOnline).toBe(8)
    expect(c.agentsOnline).toBe(30)
    expect(liveMeetings(state)).toHaveLength(5)
    const pend = pendingApprovals(state)
    expect(pend.filter((a) => a.kind === 'blocking')).toHaveLength(3)
    expect(pend.find((a) => a.detail === CROWD_RESTORE)?.detail.split('\n')).toHaveLength(7)
  })
})
