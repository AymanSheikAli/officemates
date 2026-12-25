import { describe, expect, it } from 'vitest'
import {
  HistoryPageSchema,
  type HubToUiFrame,
  HubToUiFrameSchema,
  TEAM_ROOM_ID,
  type UiMessage,
  type UiToHubFrame,
  UiToHubFrameSchema,
} from '../../src/shared/protocol'
import { isTeamMessage } from '../../web/src/chat/views'
import { CROWD_RESTORE } from '../../web/src/dev/cast'
import { FIXTURE_EPOCH, FixtureHub, type Scenario, type TimedFrame } from '../../web/src/dev/fixture'
import { LOOP } from '../../web/src/dev/story'
import { applyFrame, initialState, type OfficeState } from '../../web/src/state/reducer'
import { counters, liveMeetings, pendingApprovals } from '../../web/src/state/selectors'

/** The simulated hub with a browser's state next to it. */
class Office {
  readonly hub: FixtureHub
  readonly frames: TimedFrame[] = []
  state: OfficeState = initialState()
  t = 0

  constructor(scenario: Scenario = 'story') {
    this.hub = new FixtureHub(FIXTURE_EPOCH, scenario)
  }

  private take(list: TimedFrame[]): HubToUiFrame[] {
    for (const f of list) {
      const r = HubToUiFrameSchema.safeParse(f.frame)
      if (!r.success) throw new Error(`${f.frame.t} at ${f.t}: ${JSON.stringify(r.error.issues.slice(0, 2))}`)
      this.frames.push(f)
      this.state = applyFrame(this.state, f.frame, this.hub.wall(f.t))
    }
    return list.map((f) => f.frame)
  }

  until(t: number): this {
    for (; this.t < t; this.t = Math.min(t, this.t + 0.25)) this.take(this.hub.advance(this.t))
    this.take(this.hub.advance(t))
    return this
  }

  send(frame: UiToHubFrame): HubToUiFrame[] {
    return this.take(this.hub.handle(UiToHubFrameSchema.parse(frame), this.t))
  }

  say(names: string[], text: string, extra: { reqId?: string; replyTo?: string } = {}): HubToUiFrame[] {
    return this.send({
      t: 'operator.say',
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      recipients: names.map((n) => this.hub.agentId(n)),
      text,
      ...extra,
    })
  }

  rest<T>(method: string, path: string, body: unknown = null): { status: number; body: T; text?: string } {
    return this.hub.rest(method, path, body, this.t) as { status: number; body: T; text?: string }
  }

  team(): UiMessage[] {
    return this.state.messages.filter(isTeamMessage)
  }
}

describe('fixture hub', () => {
  it('sends only frames the real schema accepts, over several rounds', () => {
    const office = new Office().until(LOOP * 3 + 5)
    expect(office.frames.length).toBeGreaterThan(200)
  })

  it('starts with a snapshot and keeps time order', () => {
    const { frames } = new Office().until(LOOP + 2)
    expect(frames[0]?.frame.t).toBe('snapshot')
    for (let i = 1; i < frames.length; i++) expect(frames[i]!.t).toBeGreaterThanOrEqual(frames[i - 1]!.t)
  })

  it('is the same on every run', () => {
    const play = () => new Office().until(30).frames.map((f) => JSON.stringify(f))
    expect(play()).toEqual(play())
  })

  it('tells the story: arrival, question, meeting, approval, file, and a report to the person', () => {
    const at = (t: number) => new Office().until(t).state
    const s0 = at(0.5)
    expect(s0.ready).toBe(true)
    expect(s0.demo).toBe(true)
    expect(counters(s0).agentsOnline).toBe(4)
    expect(counters(at(3)).agentsOnline).toBe(5)
    expect(at(10).messages.filter((m) => m.type === 'answer').length).toBeGreaterThan(0)
    expect(liveMeetings(at(20)).map((m) => m.topic)).toEqual(['Orders API'])
    const pending = pendingApprovals(at(24))
    expect(pending).toHaveLength(1)
    expect(pending[0]?.fields?.[0]?.value).toContain('ALTER TABLE orders')
    expect(pending[0]?.triggeredByLabel).toBe('backend@frankfurt-api')
    const s28 = at(28)
    expect(s28.artifacts.some((a) => a.name === 'orders.openapi.yaml' && a.version === 2)).toBe(true)
    expect(pendingApprovals(s28)).toHaveLength(0)
    expect(liveMeetings(at(35))).toHaveLength(0)
    expect(new Office().until(37).team().at(-1)?.text).toContain('We agreed on the orders API')
    expect(counters(at(47)).agentsOnline).toBe(4)
  })

  it('lets a decision of the person win over the scripted one', () => {
    const office = new Office().until(22)
    const approval = pendingApprovals(office.state)[0]!
    const out = office.send({ t: 'approval.decide', approvalId: approval.approvalId, decision: 'deny' })
    expect(out.find((f) => f.t === 'approval.update')).toMatchObject({ approval: { status: 'denied' } })
    const before = office.frames.length
    office.until(30)
    expect(office.frames.slice(before).some((f) => f.frame.t === 'approval.update')).toBe(false)
  })

  it('passes a team message on: received, read, answered', () => {
    const office = new Office().until(3)
    const out = office.say(['frontend', 'designer'], 'How far are you?', { reqId: 'r1' })
    const sent = office.team().at(-1)!
    expect(out.at(-1)).toEqual({ t: 'result', reqId: 'r1', ok: true, id: sent.id })
    expect(sent.recipients?.map((r) => r.state)).toEqual(['queued', 'queued'])
    office.until(3.5)
    expect(office.team().find((m) => m.id === sent.id)?.delivery?.state).toBe('delivered')
    office.until(5)
    expect(office.team().find((m) => m.id === sent.id)?.delivery?.state).toBe('acked')
    office.until(9)
    const answers = office.team().filter((m) => m.replyTo === sent.id)
    expect(answers.map((m) => m.fromLabel)).toEqual(['frontend@macbook-pro', 'designer@macbook-pro'])
  })

  it('keeps a message for an agent that is offline', () => {
    const office = new Office().until(0.5)
    office.say(['reviewer'], 'Ping')
    office.until(8)
    expect(office.team().find((m) => m.text === 'Ping')?.recipients?.[0]?.state).toBe('queued')
  })

  it('answers a request that cannot be done with a reason, and with a toast when nobody asked for one', () => {
    const office = new Office().until(3)
    const id = office.hub.agentId('frontend')
    expect(office.send({ t: 'agent.forget', reqId: 'r2', agentId: id })).toEqual([
      { t: 'result', reqId: 'r2', ok: false, error: expect.stringContaining('online') },
    ])
    expect(office.send({ t: 'agent.forget', agentId: id })).toMatchObject([{ t: 'toast', level: 'error' }])
    const taken = office.send({ t: 'agent.rename', reqId: 'r3', agentId: id, name: 'designer' })
    expect(taken).toMatchObject([{ t: 'result', ok: false }])
    office.send({ t: 'agent.rename', reqId: 'r4', agentId: id, name: 'web' })
    expect(office.state.agents.get(id)).toMatchObject({ name: 'web', handle: 'web@macbook-pro' })
  })

  it('starts a meeting for the person', () => {
    const office = new Office().until(3)
    const invite = [office.hub.agentId('frontend'), office.hub.agentId('designer')]
    const out = office.send({ t: 'meeting.start', reqId: 'r5', topic: 'Colours', invite })
    const meeting = liveMeetings(office.state)[0]!
    expect(out.at(-1)).toMatchObject({ t: 'result', ok: true, id: meeting.meetingId })
    expect(meeting.createdBy.kind).toBe('operator')
    expect(meeting.members.map((m) => m.kind)).toEqual(['operator', 'agent', 'agent'])
  })

  it('connects an app: link, token, first contact, and gone again after revoking', () => {
    const office = new Office().until(1)
    const made = office.rest<{ link: { linkId: string; agentId: string }; token: string }>(
      'POST',
      '/api/links',
      { name: 'cursor' },
    )
    expect(made.body.token).toMatch(/^omk_/)
    office.until(1)
    expect(office.state.links).toMatchObject([{ name: 'cursor', peerTalk: false }])
    office.until(8)
    expect(office.state.links[0]?.client).toBe('cursor 2.4')
    expect(office.state.agents.get(made.body.link.agentId)?.online).toBe(true)
    office.rest('POST', `/api/links/${made.body.link.linkId}/revoke`)
    office.until(8)
    expect(office.state.links).toEqual([])
    expect(office.state.agents.has(made.body.link.agentId)).toBe(false)
  })

  it('serves the other calls the page makes', () => {
    const office = new Office().until(14)
    const meeting = liveMeetings(office.state)[0]!
    office.send({ t: 'operator.say', to: { kind: 'room', roomId: meeting.meetingId }, text: 'hello room' })
    expect(office.state.messages.at(-1)?.text).toBe('hello room')
    expect(office.rest('GET', '/api/session').body).toMatchObject({ authenticated: true, demo: true })
    expect(office.rest<{ joinCommand: string }>('POST', '/api/invites', {}).body.joinCommand).toMatch(
      /^officemates join /,
    )
    expect(office.rest('GET', '/api/artifacts/tokens.css').status).toBe(200)
    expect(office.rest('GET', `/api/meetings/${meeting.meetingId}/export`).text).toContain('# Orders API')
    expect(office.rest('GET', '/api/nothing').status).toBe(404)
  })

  it('serves older messages page by page without gaps', () => {
    const office = new Office('crowd').until(1)
    const seen: string[] = []
    let before = ''
    for (let more = true; more; ) {
      const res = office.rest('GET', `/api/messages?view=team&limit=40${before ? `&before=${before}` : ''}`)
      const page = HistoryPageSchema.parse(res.body)
      seen.unshift(...page.messages.map((m) => m.id))
      before = page.messages[0]?.id ?? ''
      more = page.more
    }
    expect(seen.length).toBeGreaterThan(300)
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen).toEqual([...seen].sort())
  })

  it('plays a busy hub: 8 machines, 30 agents, 5 meetings, 3 decisions at once', () => {
    const { state } = new Office('crowd').until(30)
    expect(counters(state)).toMatchObject({ machinesOnline: 8, agentsOnline: 30 })
    expect(liveMeetings(state)).toHaveLength(5)
    const blocking = pendingApprovals(state).filter((a) => a.kind === 'blocking')
    expect(blocking).toHaveLength(3)
    expect(blocking.some((a) => a.fields?.[0]?.value === CROWD_RESTORE && a.complete)).toBe(true)
    expect(blocking.filter((a) => a.complete === false)).toHaveLength(1)
  })
})
