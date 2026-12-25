// The state behind the simulated hub, and what can happen in it. Everything that changes leaves as the same
// frames a real hub sends. Scenarios (story.ts, crowd.ts) call these verbs at scripted times.

import {
  type Activity,
  type AgentInfo,
  type AgentStatus,
  type Approval,
  type ApprovalField,
  type ArtifactMeta,
  DEFAULT_POLICY,
  type DeliveryState,
  type HubInfo,
  type HubToUiFrame,
  type LinkInfo,
  type MachineInfo,
  type Meeting,
  type MeetingMember,
  type PolicyBundle,
  type Principal,
  type Stats,
  TEAM_ROOM_ID,
  type UiMessage,
} from '../../../src/shared/protocol'
import { VERSION } from '../../../src/shared/version'
import { isTeamMessage } from '../chat/views'
import { B32, B64U, fingerprint, HEX, mulberry, pick, type Rand, ulidAt } from './seed'

export interface TimedFrame {
  t: number
  frame: HubToUiFrame
}

export interface MachineDef {
  name: string
  hostname: string
  platform: string
  version?: string
  ageDays: number
  localPolicy?: MachineInfo['localPolicy']
}

export interface AgentDef {
  name: string
  machine: string
  seat: number
  vendor: AgentInfo['vendor']
  role: string
  mode: AgentInfo['mode']
  cwd: string
  project: string
  model?: string
  status?: AgentStatus
}

export interface ApprovalDef {
  agent: string
  tool: string
  summary: string
  /** Tool input fields in order; `detail` is made from them. */
  fields: { name: string; value: string; cut?: boolean }[]
  reasons: string[]
  kind?: Approval['kind']
  triggeredBy?: UiMessage | undefined
}

interface Sched {
  t: number
  run: () => void
}

/** The hub keeps far more; this is what the simulation serves as history. */
const MESSAGES_MAX = 2000
const APPROVAL_TTL_MS = 5 * 60_000

export class SimOffice {
  readonly rnd: Rand
  readonly hub: HubInfo
  readonly operatorId: string
  readonly machines = new Map<string, MachineInfo>()
  readonly agents = new Map<string, AgentInfo>()
  readonly meetings = new Map<string, Meeting>()
  readonly approvals = new Map<string, Approval>()
  readonly artifacts: ArtifactMeta[] = []
  readonly links: LinkInfo[] = []
  readonly messages: UiMessage[] = []
  policy: PolicyBundle = structuredClone(DEFAULT_POLICY)
  /** Scene time of what happens right now. Negative while the past is being set up. */
  now = 0
  private readonly contents = new Map<string, string>()
  private readonly ids = new Map<string, string>()
  private queue: Sched[] = []
  private out: TimedFrame[] = []
  private live = false

  constructor(
    private readonly epoch: number,
    name: string,
    seed = 0x0ff1ce,
  ) {
    this.rnd = mulberry(seed)
    this.hub = {
      id: `h_${pick(this.rnd, B32, 16)}`,
      name,
      publicKey: pick(this.rnd, B64U, 43),
      version: VERSION,
    }
    this.operatorId = `o_${pick(this.rnd, B32, 16)}`
  }

  // ---------- time and frames ----------

  wall(t: number = this.now): number {
    return Math.round(this.epoch + t * 1000)
  }

  at(t: number, run: () => void): void {
    this.queue.push({ t, run })
  }

  after(seconds: number, run: () => void): void {
    this.at(this.now + seconds, run)
  }

  /** From here on frames go out; what was set up before is in the snapshot. */
  open(): void {
    this.live = true
    this.now = 0
    this.emit(this.snapshot())
  }

  /** Runs what is due by `t`, each step at its own time. */
  runUntil(t: number): void {
    for (;;) {
      this.queue.sort((a, b) => a.t - b.t)
      const next = this.queue[0]
      if (!next || next.t > t) break
      this.queue.shift()
      this.now = Math.max(this.now, next.t)
      next.run()
    }
    this.now = Math.max(this.now, t)
  }

  take(): TimedFrame[] {
    const out = this.out
    this.out = []
    return out
  }

  emit(frame: HubToUiFrame): void {
    // Frames leave as copies, like JSON over a socket: the store must never share objects with this hub.
    if (this.live) this.out.push({ t: this.now, frame: structuredClone(frame) })
  }

  toast(level: 'info' | 'warn' | 'error', text: string): void {
    this.emit({ t: 'toast', level, text })
  }

  /** The newest 200 of everything and the newest 100 of the team chat, like the hub does it. */
  private snapshotMessages(): UiMessage[] {
    const newest = this.messages.slice(-200)
    const team = this.messages.filter(isTeamMessage).slice(-100)
    const wanted = new Set([...newest, ...team])
    return this.messages.filter((m) => wanted.has(m))
  }

  snapshot(): HubToUiFrame {
    return {
      t: 'snapshot',
      hub: this.hub,
      machines: [...this.machines.values()],
      agents: [...this.agents.values()],
      meetings: [...this.meetings.values()],
      approvals: [...this.approvals.values()],
      messages: this.snapshotMessages(),
      artifacts: [...this.artifacts].reverse(),
      links: this.links,
      policy: this.policy,
      stats: this.stats(),
      demo: true,
    }
  }

  stats(): Stats {
    const online = [...this.agents.values()].filter((a) => a.online).length
    const machinesOnline = [...this.machines.values()].filter((m) => m.online && m.status === 'approved')
    return {
      machinesOnline: machinesOnline.length,
      agentsOnline: online,
      activeMeetings: [...this.meetings.values()].filter((m) => m.status !== 'ended').length,
      messagesToday: this.messages.filter((m) => m.ts >= this.epoch - 9 * 3_600_000).length,
      tokensToday: 182_400 + Math.max(0, Math.floor(this.now * 830)),
    }
  }

  // ---------- ids ----------

  /** The id something has under its scripted name. */
  id(key: string, prefix: string): string {
    let v = this.ids.get(key)
    if (!v) {
      v = `${prefix}${pick(this.rnd, B32, 16)}`
      this.ids.set(key, v)
    }
    return v
  }

  deviceId(machine: string): string {
    return this.id(`device:${machine}`, 'd_')
  }

  agentId(name: string): string {
    return this.id(`agent:${name}`, 'a_')
  }

  private messageId(): string {
    return `m_${ulidAt(this.wall(), this.rnd)}`
  }

  roomId(): string {
    return `r_${ulidAt(this.wall(), this.rnd)}`
  }

  private sig(): string {
    return pick(this.rnd, B64U, 86)
  }

  // ---------- machines and agents ----------

  addMachine(def: MachineDef, status: MachineInfo['status'] = 'approved'): MachineInfo {
    const deviceId = this.deviceId(def.name)
    const machine: MachineInfo = {
      deviceId,
      name: def.name,
      hostname: def.hostname,
      platform: def.platform,
      publicKey: pick(this.rnd, B64U, 43),
      fingerprint: fingerprint(this.rnd),
      status,
      online: true,
      version: def.version ?? VERSION,
      createdAt: this.wall() - def.ageDays * 86_400_000,
      lastSeenAt: this.wall(),
    }
    if (def.localPolicy) machine.localPolicy = def.localPolicy
    this.machines.set(deviceId, machine)
    this.emit({ t: 'machine.update', machine })
    return machine
  }

  addAgent(def: AgentDef): AgentInfo {
    const status = def.status ?? { state: 'idle', since: this.wall() }
    const agent: AgentInfo = {
      agentId: this.agentId(def.name),
      name: def.name,
      role: def.role,
      vendor: def.vendor,
      mode: def.mode,
      cwd: def.cwd,
      project: def.project,
      capabilities: { tools: true },
      deviceId: this.deviceId(def.machine),
      handle: `${def.name}@${def.machine}`,
      online: status.state !== 'offline',
      status,
      seat: def.seat,
      level: 'collaborate',
      lastSeenAt: status.state === 'offline' ? status.since : this.wall(),
    }
    if (def.model) agent.model = def.model
    this.agents.set(agent.agentId, agent)
    this.emit({ t: 'agent.update', agent })
    return agent
  }

  agent(name: string): AgentInfo {
    const a = this.agents.get(this.agentId(name))
    if (!a) throw new Error(`unknown simulated agent ${name}`)
    return a
  }

  /** The scripted name of an agent, which stays when the person renames it. */
  keyOf(agentId: string): string | undefined {
    for (const [k, v] of this.ids) if (v === agentId && k.startsWith('agent:')) return k.slice(6)
    return undefined
  }

  setStatus(name: string, state: AgentStatus['state'], activity?: Activity, note?: string): void {
    const a = this.agents.get(this.agentId(name))
    if (!a) return
    const status: AgentStatus = { state, since: this.wall() }
    if (activity) status.activity = activity
    if (note) status.note = note
    a.status = status
    this.emit({ t: 'agent.status', agentId: a.agentId, status })
  }

  setOnline(name: string, online: boolean): void {
    const a = this.agents.get(this.agentId(name))
    if (!a) return
    a.online = online
    a.lastSeenAt = this.wall()
    a.status = { state: online ? 'idle' : 'offline', since: this.wall() }
    this.emit({ t: 'agent.update', agent: a })
  }

  // ---------- messages ----------

  private principal(name: string): Principal {
    const a = this.agent(name)
    return { kind: 'agent', agentId: a.agentId, deviceId: a.deviceId }
  }

  private push(
    m: Pick<UiMessage, 'from' | 'to' | 'type' | 'text' | 'fromLabel' | 'toLabel'> & Partial<UiMessage>,
  ): UiMessage {
    const full: UiMessage = { v: 1, id: this.messageId(), ts: this.wall(), sig: this.sig(), ...m }
    this.messages.push(full)
    if (this.messages.length > MESSAGES_MAX) this.messages.splice(0, this.messages.length - MESSAGES_MAX)
    this.emit({ t: 'message', message: full })
    return full
  }

  /** One agent writes to another. */
  direct(
    from: string,
    to: string,
    type: UiMessage['type'],
    text: string,
    replyTo?: UiMessage | undefined,
  ): UiMessage {
    const target = this.agent(to)
    return this.push({
      from: this.principal(from),
      to: { kind: 'agent', agentId: target.agentId },
      type,
      text,
      fromLabel: this.agent(from).handle,
      toLabel: target.handle,
      ...(replyTo ? { replyTo: replyTo.id } : {}),
    })
  }

  /** An agent writes to the person. */
  toOperator(from: string, text: string, extra: Partial<UiMessage> = {}): UiMessage {
    return this.push({
      from: this.principal(from),
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      type: extra.replyTo ? 'answer' : 'chat',
      text,
      fromLabel: this.agent(from).handle,
      toLabel: 'operator',
      ...extra,
    })
  }

  /** The person writes to agents. */
  fromOperator(recipients: readonly string[], text: string, replyTo?: UiMessage | undefined): UiMessage {
    const names = recipients.map((id) => this.agents.get(id)?.handle ?? id)
    const m = this.push({
      from: { kind: 'operator', operatorId: this.operatorId },
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      type: replyTo?.type === 'ask' ? 'answer' : 'chat',
      text,
      fromLabel: 'operator',
      toLabel: names.join(', ').slice(0, 200),
      recipients: recipients.map((agentId) => ({ agentId, state: 'queued' as const })),
      delivery: { state: 'queued', recipients: recipients.length, delivered: 0, acked: 0 },
      ...(replyTo ? { replyTo: replyTo.id } : {}),
    })
    return m
  }

  /** The message got as far as `state` with one of its recipients. */
  reach(m: UiMessage, agentId: string, state: DeliveryState): void {
    const list = m.recipients
    const r = list?.find((x) => x.agentId === agentId)
    if (!list || !r) return
    r.state = state
    const acked = list.filter((x) => x.state === 'acked').length
    const queued = list.filter((x) => x.state === 'queued').length
    m.delivery = {
      state: queued > 0 ? 'queued' : acked === list.length ? 'acked' : 'delivered',
      recipients: list.length,
      delivered: list.length - queued,
      acked,
    }
    this.emit({ t: 'message.delivery', id: m.id, delivery: m.delivery, recipients: list })
  }

  // ---------- meetings ----------

  startMeeting(host: string | 'operator', topic: string, agenda: string, invite: readonly string[]): Meeting {
    const now = this.wall()
    const member = (kind: MeetingMember['kind'], id: string): MeetingMember => ({ kind, id, joinedAt: now })
    const byOperator = host === 'operator'
    const meeting: Meeting = {
      meetingId: this.roomId(),
      topic,
      agenda,
      createdBy: byOperator ? { kind: 'operator', operatorId: this.operatorId } : this.principal(host),
      createdAt: now,
      status: 'active',
      members: [
        byOperator ? member('operator', this.operatorId) : member('agent', this.agentId(host)),
        ...invite.map((k) => member('agent', this.agentId(k))),
      ],
      turns: 0,
      maxTurns: this.policy.meeting.maxTurns,
      deadline: now + this.policy.meeting.maxMinutes * 60_000,
      lastMessageAt: now,
    }
    this.meetings.set(meeting.meetingId, meeting)
    this.emit({ t: 'meeting.update', meeting })
    const by = byOperator ? 'The operator' : this.agent(host).handle
    for (const name of invite)
      this.push({
        from: { kind: 'system' },
        to: { kind: 'agent', agentId: this.agentId(name) },
        type: 'system',
        text: `${by} invited you to meeting '${topic}' (${meeting.meetingId}).`,
        fromLabel: 'officemates',
        toLabel: this.agent(name).handle,
        roomTopic: topic,
        roomId: meeting.meetingId,
      })
    return meeting
  }

  inMeeting(from: string | 'operator', meeting: Meeting, text: string, extra: Partial<UiMessage> = {}): void {
    if (meeting.status === 'ended') return
    const byOperator = from === 'operator'
    this.push({
      from: byOperator ? { kind: 'operator', operatorId: this.operatorId } : this.principal(from),
      to: { kind: 'room', roomId: meeting.meetingId },
      type: 'chat',
      text,
      fromLabel: byOperator ? 'operator' : this.agent(from).handle,
      toLabel: meeting.topic,
      roomTopic: meeting.topic,
      ...extra,
    })
    if (!byOperator) meeting.turns += 1
    meeting.lastMessageAt = this.wall()
    this.emit({ t: 'meeting.update', meeting })
  }

  endMeeting(meeting: Meeting, reason: NonNullable<Meeting['endReason']>, summary?: string): void {
    if (meeting.status === 'ended') return
    meeting.status = 'ended'
    meeting.endedAt = this.wall()
    meeting.endReason = reason
    if (summary) meeting.summary = summary
    this.emit({ t: 'meeting.update', meeting })
  }

  // ---------- files ----------

  share(
    by: string,
    file: { name: string; mime: string; content: string; version?: number; note?: string },
    roomId?: string,
  ): ArtifactMeta {
    const last = this.artifacts.filter((a) => a.name === file.name).pop()
    const meta: ArtifactMeta = {
      name: file.name,
      version: last ? last.version + 1 : (file.version ?? 1),
      mime: file.mime,
      size: new TextEncoder().encode(file.content).length,
      sha256: pick(this.rnd, HEX, 64),
      by: this.principal(by),
      createdAt: this.wall(),
    }
    if (roomId) meta.roomId = roomId
    if (file.note) meta.note = file.note
    this.artifacts.push(meta)
    this.contents.set(`${meta.name}@${meta.version}`, file.content)
    this.emit({ t: 'artifact.update', artifact: meta })
    return meta
  }

  /** What a message about a shared file carries. */
  fileMessage(meta: ArtifactMeta): Partial<UiMessage> {
    const { name, version, mime, size, sha256 } = meta
    return { type: 'artifact', artifact: { name, version, mime, size, sha256 } }
  }

  file(name: string, version?: number): { artifact: ArtifactMeta; content: string } | null {
    const all = this.artifacts.filter((a) => a.name === name)
    const artifact = version === undefined ? all[all.length - 1] : all.find((a) => a.version === version)
    if (!artifact) return null
    return { artifact, content: this.contents.get(`${artifact.name}@${artifact.version}`) ?? '' }
  }

  // ---------- approvals ----------

  requestApproval(def: ApprovalDef): Approval {
    const a = this.agent(def.agent)
    const fields: ApprovalField[] = def.fields.map((f) => ({
      name: f.name,
      value: f.value,
      length: f.cut ? f.value.length + 18_000 : f.value.length,
      truncated: f.cut === true,
      redacted: false,
    }))
    const approval: Approval = {
      approvalId: `p_${ulidAt(this.wall(), this.rnd)}`,
      agentId: a.agentId,
      deviceId: a.deviceId,
      kind: def.kind ?? 'blocking',
      tool: def.tool,
      summary: def.summary,
      detail: (def.fields[0]?.value ?? '').slice(0, 4000),
      reasons: def.reasons,
      status: 'pending',
      createdAt: this.wall(),
      expiresAt: this.wall() + APPROVAL_TTL_MS,
      fields,
      complete: !fields.some((f) => f.truncated),
      inputSha256: pick(this.rnd, HEX, 64),
    }
    if (def.triggeredBy) {
      approval.triggeredBy = def.triggeredBy.id
      approval.triggeredByLabel = def.triggeredBy.fromLabel
    }
    this.approvals.set(approval.approvalId, approval)
    this.emit({ t: 'approval.update', approval })
    return approval
  }

  settle(
    approval: Approval,
    status: 'allowed' | 'denied' | 'cancelled',
    resolution: NonNullable<Approval['resolution']>,
    by = status === 'cancelled' ? 'device' : this.operatorId,
  ): boolean {
    if (approval.status !== 'pending') return false
    approval.status = status
    approval.decidedAt = this.wall()
    approval.decidedBy = by
    approval.resolution = resolution
    this.emit({ t: 'approval.update', approval })
    return true
  }
}
