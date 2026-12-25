// A simulated hub for ?fixture=1: it plays a scripted office as real protocol frames (the same snapshot and
// updates the hub sends) and answers the browser's frames and REST calls, so the page runs with no hub.
// Deterministic: a fixed epoch, seeded ids and scripted times, which makes ?t=SECONDS screenshots exact.
// Pure and DOM-free, so the unit tests can check every frame against the shared schemas.

import {
  type AgentInfo,
  type Approval,
  LINK_PLATFORM,
  type LinkInfo,
  type MachineInfo,
  type Meeting,
  TEAM_ROOM_ID,
  type UiMessage,
  type UiToHubFrame,
} from '../../../src/shared/protocol'
import { belongsTo, type ChatView } from '../chat/views'
import { ANSWERS } from './cast'
import { scheduleCrowd, seedCrowd } from './crowd'
import { B32, B64U, pick } from './seed'
import { SimOffice, type TimedFrame } from './sim-office'
import { afterDecision, LOOP, scheduleStory, seedStory } from './story'

export type { TimedFrame } from './sim-office'

/** 2026-11-12 09:30 UTC: a fixed clock so screenshots never change. */
export const FIXTURE_EPOCH = Date.UTC(2026, 10, 12, 9, 30, 0)

/** 'story': a small shop team (?fixture=1). 'crowd': a busy office for layout checks (?fixture=crowd). */
export type Scenario = 'story' | 'crowd'

export interface RestResponse {
  status: number
  body: unknown
  /** text/markdown exports */
  text?: string
}

type Frame<T extends UiToHubFrame['t']> = Extract<UiToHubFrame, { t: T }>

interface AuditRow {
  seq: number
  ts: number
  actor: string
  action: string
  target: string | null
  detail: Record<string, unknown>
}

/** Something the person asked for that the hub refuses, in the words it uses. */
class Refused extends Error {}

/** The simulated hub. Call advance(t) with a non-decreasing scene time; it returns the frames due by then. */
export class FixtureHub {
  private readonly office: SimOffice
  private started = false
  private rounds = -1
  private readonly audit: AuditRow[] = []
  private readonly answered = new Map<string, number>()
  private invites: { id: string; createdAt: number; expiresAt: number; autoApprove: boolean }[] = []

  constructor(
    epoch = FIXTURE_EPOCH,
    readonly scenario: Scenario = 'story',
  ) {
    this.office = new SimOffice(epoch, scenario === 'crowd' ? 'platform team' : 'shop team')
    if (scenario === 'crowd') seedCrowd(this.office)
    else seedStory(this.office)
    this.openingLog()
  }

  wall(t?: number): number {
    return this.office.wall(t)
  }

  agentId(name: string): string {
    return this.office.agentId(name)
  }

  /** Frames for everything scheduled up to t (inclusive), in order, each stamped with its own time. */
  advance(t: number): TimedFrame[] {
    this.runTo(t)
    return this.office.take()
  }

  private runTo(t: number): void {
    if (!this.started) {
      this.started = true
      this.office.open()
      if (this.scenario === 'crowd') scheduleCrowd(this.office)
    }
    if (this.scenario === 'story')
      while (this.rounds < Math.floor(t / LOOP) + 1) scheduleStory(this.office, ++this.rounds)
    this.office.runUntil(t)
  }

  /** What a person did to get this far: started the hub, signed in and let the computers join. */
  private openingLog(): void {
    this.log('hub.start', 'hub', null, {}, -3600)
    this.log('login.ok', 'operator', null, { browser: 'Chrome on macOS', ip: '127.0.0.1' }, -3560)
    for (const [i, { deviceId, name }] of [...this.office.machines.values()].entries()) {
      const t = -3500 + i * 120
      this.log('invite.create', 'operator', null, { autoApprove: false }, t)
      this.log('pair.ok', 'anonymous', deviceId, { name, status: 'pending' }, t + 45)
      this.log('device.approve', 'operator', deviceId, { name }, t + 55)
    }
  }

  private log(
    action: string,
    actor: string,
    target: string | null,
    detail: Record<string, unknown> = {},
    t = this.office.now,
  ): void {
    this.audit.push({ seq: this.audit.length + 1, ts: this.wall(t), actor, action, target, detail })
  }

  // ---------- frames from the browser ----------

  /** Applies a frame at time t and returns the frames it causes; answers that take time come later. */
  handle(frame: UiToHubFrame, t: number): TimedFrame[] {
    this.runTo(t)
    const reqId = 'reqId' in frame ? frame.reqId : undefined
    try {
      const id = this.apply(frame)
      if (reqId) this.office.emit({ t: 'result', reqId, ok: true, ...(id ? { id } : {}) })
    } catch (e) {
      if (!(e instanceof Refused)) throw e
      if (reqId) this.office.emit({ t: 'result', reqId, ok: false, error: e.message })
      else this.office.toast('error', e.message)
    }
    return this.office.take()
  }

  private apply(frame: UiToHubFrame): string | undefined {
    switch (frame.t) {
      case 'ping':
        return undefined
      case 'operator.say':
        return this.say(frame)
      case 'meeting.start':
        return this.startMeeting(frame)
      case 'meeting.end':
        this.office.endMeeting(this.meeting(frame.meetingId), 'operator')
        return undefined
      case 'meeting.resume': {
        const meeting = this.meeting(frame.meetingId)
        if (meeting.status !== 'paused') return undefined
        meeting.status = 'active'
        this.office.emit({ t: 'meeting.update', meeting })
        return undefined
      }
      case 'agent.rename':
        this.rename(frame)
        return undefined
      case 'agent.forget':
        this.forget(frame.agentId)
        return undefined
      case 'agent.level': {
        const agent = this.agent(frame.agentId)
        agent.level = frame.level
        const { policy } = this.office
        this.setPolicy({ ...policy, agents: { ...policy.agents, [agent.agentId]: frame.level } })
        this.office.emit({ t: 'agent.update', agent })
        return undefined
      }
      case 'approval.decide':
        this.decide(frame)
        return undefined
      case 'control':
        this.setPolicy({ ...this.office.policy, paused: frame.action === 'pause' })
        if (frame.action === 'pause') this.denyAll()
        this.log(`hub.${frame.action}`, 'operator', null)
        return undefined
      case 'policy.set': {
        const { defaultLevel, operatorTrust, meeting, rate } = frame.patch
        this.setPolicy({
          ...this.office.policy,
          ...(defaultLevel ? { defaultLevel } : {}),
          ...(operatorTrust ? { operatorTrust } : {}),
          ...(meeting ? { meeting } : {}),
          ...(rate ? { rate } : {}),
        })
        return undefined
      }
    }
  }

  private setPolicy(policy: SimOffice['policy']): void {
    this.office.policy = policy
    this.office.emit({ t: 'policy', policy })
  }

  private agent(id: string): AgentInfo {
    const a = this.office.agents.get(id)
    if (!a) throw new Refused('This agent is not in the office any more.')
    return a
  }

  private meeting(id: string): Meeting {
    const m = this.office.meetings.get(id)
    if (!m) throw new Refused('This meeting does not exist.')
    return m
  }

  private say(frame: Frame<'operator.say'>): string {
    const o = this.office
    if (frame.to.kind === 'room' && frame.to.roomId !== TEAM_ROOM_ID) {
      const meeting = this.meeting(frame.to.roomId)
      if (meeting.status === 'ended') throw new Refused('This meeting has ended.')
      if (!meeting.members.some((x) => x.kind === 'operator'))
        meeting.members.push({ kind: 'operator', id: o.operatorId, joinedAt: this.wall() })
      o.inMeeting('operator', meeting, frame.text)
      const speaker = meeting.members.find((x) => x.kind === 'agent')
      const name = speaker && o.keyOf(speaker.id)
      if (name) o.after(2.2, () => o.inMeeting(name, meeting, 'Noted, thanks.'))
      return o.messages[o.messages.length - 1]?.id ?? ''
    }
    const ids = frame.to.kind === 'agent' ? [frame.to.agentId] : (frame.recipients ?? [])
    if (ids.length === 0) throw new Refused('Nobody was chosen for this message.')
    for (const id of ids) this.agent(id)
    const m = o.fromOperator(
      ids,
      frame.text,
      o.messages.find((x) => x.id === frame.replyTo),
    )
    this.log('operator.say', 'operator', m.id, { recipients: ids })
    for (const [i, id] of ids.entries()) this.answerLater(m, id, i)
    return m.id
  }

  /** The message arrives, the agent reads it, works for a moment and answers. */
  private answerLater(m: UiMessage, agentId: string, i: number): void {
    const o = this.office
    const name = o.keyOf(agentId)
    if (!name || !o.agents.get(agentId)?.online) return
    const here = () => o.agents.get(agentId)?.online === true && !o.policy.paused
    o.after(0.3 + i * 0.08, () => here() && o.reach(m, agentId, 'delivered'))
    o.after(1 + i * 0.3, () => {
      if (!here()) return
      o.reach(m, agentId, 'acked')
      o.setStatus(name, 'working', { kind: 'think', label: 'thinking' })
    })
    o.after(3.4 + i * 1.3, () => {
      if (!here()) return
      const lines = ANSWERS[name] ?? ['Done.']
      const n = this.answered.get(name) ?? 0
      this.answered.set(name, n + 1)
      o.toOperator(name, lines[n % lines.length] as string, { replyTo: m.id })
      o.setStatus(name, 'idle')
    })
  }

  private startMeeting(frame: Frame<'meeting.start'>): string {
    const o = this.office
    const names = frame.invite.map((id) => {
      this.agent(id)
      return o.keyOf(id) as string
    })
    const meeting = o.startMeeting('operator', frame.topic, frame.agenda ?? '', names)
    for (const [i, name] of names.entries())
      o.after(11 + i * 2, () => o.inMeeting(name, meeting, 'I am here. Where do we start?'))
    return meeting.meetingId
  }

  private rename(frame: Frame<'agent.rename'>): void {
    const agent = this.agent(frame.agentId)
    const machine = this.office.machines.get(agent.deviceId)
    const taken = [...this.office.agents.values()].some(
      (a) => a !== agent && a.deviceId === agent.deviceId && a.name === frame.name,
    )
    if (taken) throw new Refused(`There is already an agent called ${frame.name} on ${machine?.name}.`)
    agent.name = frame.name
    agent.handle = `${frame.name}@${machine?.name}`
    this.office.emit({ t: 'agent.update', agent })
  }

  private forget(agentId: string): void {
    const agent = this.agent(agentId)
    if (agent.online) throw new Refused(`${agent.name} is online. Only offline agents can be removed.`)
    this.office.agents.delete(agentId)
    this.office.emit({ t: 'agent.removed', agentId })
  }

  /** Nothing waits through a pause: what asks is denied, and may ask again later. */
  private denyAll(): void {
    const o = this.office
    for (const a of o.approvals.values()) {
      if (a.status !== 'pending' || a.kind === 'terminal') continue
      o.settle(a, 'denied', 'denied by operator', 'system')
      const name = o.keyOf(a.agentId)
      if (name) afterDecision(o, name, false)
    }
  }

  private decide(frame: Frame<'approval.decide'>): void {
    const o = this.office
    const a: Approval | undefined = o.approvals.get(frame.approvalId)
    if (!a) throw new Refused('This request does not exist any more.')
    if (a.status !== 'pending') throw new Refused(`This was already decided: ${a.status}.`)
    if (a.kind === 'terminal') throw new Refused('This one is answered in the window of the agent.')
    const allowed = frame.decision === 'allow'
    o.settle(a, allowed ? 'allowed' : 'denied', allowed ? 'allowed by operator' : 'denied by operator')
    this.log('approval.decide', 'operator', a.approvalId, {
      decision: frame.decision,
      tool: a.tool,
      agentId: a.agentId,
    })
    const name = o.keyOf(a.agentId)
    if (name) afterDecision(o, name, allowed)
  }

  // ---------- REST ----------

  rest(method: string, path: string, body: unknown, t: number): RestResponse {
    this.runTo(t)
    const url = new URL(path, 'http://fixture.invalid')
    const route = `${method} ${url.pathname}`
    const input = (body ?? {}) as Record<string, unknown>
    const o = this.office
    const json = (value: unknown, status = 200): RestResponse => ({ status, body: value })
    const missing = (what: string) =>
      json({ error: { code: 'not_found', message: `This ${what} does not exist.` } }, 404)

    switch (route) {
      case 'GET /api/session': {
        const { id, name, version } = o.hub
        return json({ authenticated: true, hub: { id, name, version }, demo: true })
      }
      case 'POST /api/login':
      case 'POST /api/logout':
        return json({ ok: true })
      case 'GET /api/sessions':
        return json({ sessions: this.sessions() })
      case 'POST /api/sessions/sign-out-others':
        return json({ signedOut: 1 })
      case 'POST /api/login-links':
        return json({
          url: `https://office.example.test/login#t=${pick(o.rnd, B64U, 43)}`,
          expiresAt: this.wall() + 10 * 60_000,
        })
      case 'GET /api/invites':
        return json({ invites: this.invites })
      case 'POST /api/invites':
        return json(this.invite(input))
      case 'GET /api/links':
        return json({ links: o.links })
      case 'POST /api/links':
        return this.createLink(input)
      case 'GET /api/machines':
        return json({ machines: [...o.machines.values()] })
      case 'GET /api/messages':
        return json(this.history(url.searchParams))
      case 'GET /api/audit':
        return json({ rows: [...this.audit].reverse(), chainOk: true })
    }
    let m = /^POST \/api\/machines\/([^/]+)\/(approve|revoke|rename)$/.exec(route)
    if (m) return this.changeMachine(m[1] ?? '', m[2] ?? '', input) ?? missing('computer')
    m = /^POST \/api\/invites\/([^/]+)\/revoke$/.exec(route)
    if (m) {
      this.invites = this.invites.filter((i) => i.id !== m?.[1])
      return json({ ok: true })
    }
    if (/^POST \/api\/sessions\/[^/]+\/sign-out$/.test(route)) return json({ ok: true })
    m = /^POST \/api\/links\/([^/]+?)(\/revoke)?$/.exec(route)
    if (m) return this.changeLink(m[1] ?? '', m[2] !== undefined, input) ?? missing('connection')
    m = /^GET \/api\/artifacts\/([^/]+)$/.exec(route)
    if (m) {
      const version = url.searchParams.get('version')
      const file = o.file(decodeURIComponent(m[1] ?? ''), version ? Number(version) : undefined)
      return file ? json(file) : missing('file')
    }
    m = /^GET \/api\/meetings\/([^/]+)\/export$/.exec(route)
    if (m) {
      const meeting = o.meetings.get(m[1] ?? '')
      return meeting ? { status: 200, body: null, text: this.transcript(meeting) } : missing('meeting')
    }
    return missing('page')
  }

  private sessions(): unknown[] {
    const row = (id: string, browser: string, days: number, current: boolean) => ({
      id,
      createdAt: this.wall() - days * 86_400_000,
      lastSeenAt: this.wall() - (current ? 0 : 3 * 3_600_000),
      expiresAt: this.wall() + 20 * 86_400_000,
      address: current ? '127.0.0.1' : '100.64.0.7',
      browser,
      current,
    })
    return [row('s1', 'Chrome on macOS', 6, true), row('s2', 'Safari on iOS', 2, false)]
  }

  private invite(input: Record<string, unknown>): unknown {
    const o = this.office
    const code = pick(o.rnd, B32, 10).toUpperCase()
    const display = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`
    const ttl = typeof input.ttlMinutes === 'number' ? input.ttlMinutes : 15
    const expiresAt = this.wall() + ttl * 60_000
    this.invites.push({
      id: pick(o.rnd, B32, 12),
      createdAt: this.wall(),
      expiresAt,
      autoApprove: input.autoApprove === true,
    })
    return {
      code: display,
      expiresAt,
      joinCommand: `officemates join https://office.example.test ${display}`,
    }
  }

  /** The page of a chat that ends before `before`, like GET /api/messages. */
  private history(q: URLSearchParams): { messages: UiMessage[]; more: boolean } {
    const id = q.get('id') ?? ''
    const kind = q.get('view')
    const view: ChatView =
      kind === 'agent' || kind === 'meeting' ? { kind, id } : { kind: kind === 'talk' ? 'talk' : 'team' }
    const all = this.office.messages.filter((m) => belongsTo(m, view))
    const end = q.has('before') ? all.findIndex((m) => m.id === q.get('before')) : all.length
    const from = Math.max(0, end - Number(q.get('limit') ?? 50))
    return { messages: end < 0 ? [] : all.slice(from, end), more: from > 0 && end > 0 }
  }

  private changeMachine(id: string, action: string, input: Record<string, unknown>): RestResponse | null {
    const o = this.office
    const machine = o.machines.get(id)
    if (!machine) return null
    const before = machine.name
    if (action === 'approve') {
      machine.status = 'approved'
      this.firstAgent(machine)
    } else if (action === 'rename') machine.name = String(input.name)
    else {
      machine.status = 'revoked'
      machine.online = false
      for (const a of o.agents.values())
        if (a.deviceId === id && a.online) o.setOnline(o.keyOf(a.agentId) ?? '', false)
    }
    o.emit({ t: 'machine.update', machine })
    this.log(`device.${action}`, 'operator', id, { name: before, from: before, to: machine.name })
    return { status: 200, body: { machine: { ...machine } } }
  }

  /** Somebody starts a session on the computer that was just let in. */
  private firstAgent(machine: MachineInfo): void {
    const o = this.office
    const name = 'retoucher'
    if (o.agents.has(o.agentId(name))) return
    o.after(5, () => {
      if (machine.status !== 'approved') return
      o.addAgent({
        name,
        machine: machine.name,
        seat: 0,
        vendor: 'claude-code',
        role: 'Product photos',
        mode: 'interactive',
        cwd: '/Users/studio/photos',
        project: 'photos',
      })
      o.setOnline(name, true)
    })
  }

  private createLink(input: Record<string, unknown>): RestResponse {
    const o = this.office
    const name = String(input.name ?? '')
    if (o.links.some((l) => l.name === name))
      return {
        status: 409,
        body: { error: { code: 'conflict', message: `There is already a connection called ${name}.` } },
      }
    if (!o.machines.has(o.deviceId('mcp')))
      o.addMachine({ name: 'mcp', hostname: 'hub', platform: LINK_PLATFORM, ageDays: 0 })
    o.addAgent({
      name,
      machine: 'mcp',
      seat: o.links.length,
      vendor: 'other',
      role: '',
      mode: 'interactive',
      cwd: '',
      project: '',
      status: { state: 'offline', since: this.wall() },
    })
    const link: LinkInfo = {
      linkId: o.id(`link:${name}`, 'l_'),
      agentId: o.agentId(name),
      name,
      peerTalk: input.peerTalk === true,
      createdAt: this.wall(),
    }
    o.links.push(link)
    o.emit({ t: 'links', links: o.links })
    // The person pastes the setup into the app, and it connects.
    o.after(6, () => {
      if (!o.links.includes(link)) return
      link.lastUsedAt = this.wall()
      link.client = 'cursor 2.4'
      o.emit({ t: 'links', links: o.links })
      o.setOnline(name, true)
    })
    const token = `omk_${pick(o.rnd, B64U, 43)}`
    return { status: 200, body: { link, token, url: 'https://office.example.test/mcp' } }
  }

  private changeLink(id: string, revoke: boolean, input: Record<string, unknown>): RestResponse | null {
    const o = this.office
    const at = o.links.findIndex((l) => l.linkId === id)
    const link = o.links[at]
    if (!link) return null
    if (revoke) {
      o.links.splice(at, 1)
      o.agents.delete(link.agentId)
      o.emit({ t: 'agent.removed', agentId: link.agentId })
    } else link.peerTalk = input.peerTalk === true
    o.emit({ t: 'links', links: o.links })
    return { status: 200, body: revoke ? { ok: true } : { link } }
  }

  private transcript(meeting: Meeting): string {
    const lines = this.office.messages
      .filter((x) => x.to.kind === 'room' && x.to.roomId === meeting.meetingId)
      .map((x) => `- **${x.fromLabel}**: ${x.text}`)
    const summary = meeting.summary ? `## Summary\n\n${meeting.summary}\n\n` : ''
    return `# ${meeting.topic}\n\n${summary}## Transcript\n\n${lines.join('\n')}\n`
  }
}
