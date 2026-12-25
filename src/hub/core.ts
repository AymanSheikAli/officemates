import type { KeyObject } from 'node:crypto'
import { sha256Hex, signObject } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'
import {
  type AgentInfo,
  type AgentUsage,
  type DeviceToHubFrame,
  type Envelope,
  type HubInfo,
  type HubToDeviceFrame,
  type HubToUiFrame,
  type LocalPolicy,
  type MachineInfo,
  type Meeting,
  RECIPIENTS_MAX,
  type Stats,
  type Target,
  type UiToHubFrame,
  type UnsignedEnvelope,
} from '../shared/protocol'
import { AnonymousAudit } from './anon-audit'
import { Approvals } from './approvals'
import { Artifacts } from './artifacts'
import { AuditChain } from './audit-chain'
import type { AgentRow, DeviceRow, HubDb, RoomRow } from './db'
import { Delivery } from './delivery'
import { Directory } from './directory'
import { History } from './history'
import { Links } from './links'
import { Meetings } from './meetings'
import { Messaging, type SayOptions } from './messaging'
import { OperatorAuth } from './operator-auth'
import { PolicyService } from './policy'
import {
  agentHandle,
  agentInfo,
  type HandleLookup,
  machineInfo,
  meetingView,
  settledApproval,
  uiAgentInfo,
  uiMachineInfo,
} from './views'

/** WebSocket close codes the hub uses. Devices treat 4401/4403 as final; everything else reconnects. */
export const CLOSE = {
  badRequest: 4400,
  unauthorized: 4401,
  revoked: 4403,
  timeout: 4408,
  replaced: 4409,
  pendingExpired: 4425,
  shutdown: 1001,
  /** Too many connections still in the handshake; try again shortly. */
  busy: 1013,
} as const

export interface DeviceConnInfo {
  version: string
  hostname: string
  platform: string
  /** The machine's own safety settings, as its auth frame reported them (display only). */
  localPolicy?: LocalPolicy
}

/** An authenticated (or pending) device socket, as the core sees it. */
export interface DeviceConn {
  readonly deviceId: string
  readonly remoteAddress: string
  readonly info: DeviceConnInfo
  lastFrameAt: number
  /** Bytes sent but not yet written to the network (the machine is slow to read). */
  readonly bufferedAmount: number
  send(frame: HubToDeviceFrame): void
  close(code: number, reason: string): void
}

/** A paired-but-unapproved device kept connected until the operator decides. */
export interface PendingConn extends DeviceConn {
  promote(): void
}

export interface UiConn {
  readonly sessionHash: string
  send(frame: HubToUiFrame): void
  close(code: number, reason: string): void
}

export interface HubIdentity {
  id: string
  name: string
  publicKey: string
  privateKey: KeyObject
  operatorId: string
}

export interface HubCoreOptions {
  db: HubDb
  identity: HubIdentity
  logger: Logger
  version: string
  demo: boolean
}

const SNAPSHOT_ARTIFACTS = 200
const SNAPSHOT_APPROVALS = 50
const SNAPSHOT_ENDED_MEETINGS = 20
/** Bytes of agents and meetings the welcome itself carries; the rest follows in update frames. */
const WELCOME_BUDGET = 1024 * 1024

/**
 * What one machine (or one agent) may make the hub store and send. Per-agent budgets alone are not enough:
 * a machine registers as many agents as it likes.
 */
export const DEFAULT_HUB_LIMITS = {
  /** Agents one machine may have registered; past it the least recently seen offline one is forgotten. */
  agentsPerDevice: 64,
  openMeetingsPerAgent: 5,
  openMeetingsPerDevice: 20,
  /** Messages, meeting starts and artifact uploads of all of a machine's agents together. */
  deviceMessagesPerMinute: 120,
  /** Bytes of message text from all of a machine's agents together. */
  deviceMessageBytesPerMinute: 2 * 1024 * 1024,
  deviceMessageBytesPerDay: 64 * 1024 * 1024,
  deviceArtifactBytesPerMinute: 8 * 1024 * 1024,
  /** Stored artifact versions uploaded by one machine's agents. */
  deviceArtifactQuota: 100 * 1024 * 1024,
  hubArtifactQuota: 2 * 1024 * 1024 * 1024,
  approvalsPerAgentPerMinute: 30,
  approvalsPerDevicePerMinute: 60,
  /** Unacknowledged messages kept for one agent; older ones are given up when more arrive. */
  queuedPerAgent: 1000,
  /** Newest versions kept per artifact name and uploading machine (versions messages refer to stay). */
  artifactVersionsKept: 10,
  /** Messages (and their delivery records), settled approvals and idle rooms older than this are deleted. */
  messageRetentionMs: LIMITS.MESSAGE_KEEP_MS,
  /**
   * Device sockets still in the challenge, hub-wide, from addresses without a recent approved machine.
   * When all are taken the oldest gives way to the new one.
   */
  preAuthSlots: 256,
  /** More of them for addresses an approved machine connected from lately; strangers never get these. */
  preAuthKnownSlots: 64,
  /** Device sockets in the challenge per client address (an IPv6 /64 counts as one). Loopback is exempt. */
  preAuthPerAddress: 8,
  /** Device socket attempts per client address and minute. Loopback is exempt. */
  deviceUpgradesPerAddressPerMinute: 120,
  /**
   * Device socket attempts per second from addresses without a recent approved machine, hub-wide (burst,
   * then rate): bounds the handshake work strangers cause, however many addresses they use.
   */
  deviceUpgradesHubBurst: 200,
  deviceUpgradesHubPerSecond: 50,
}
export type HubLimits = { -readonly [K in keyof typeof DEFAULT_HUB_LIMITS]: number }

const targetId = (to: Target): string => (to.kind === 'agent' ? to.agentId : to.roomId)

export function startOfLocalDay(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function localDayKey(now: number): string {
  const d = new Date(now)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

/**
 * Transport-independent hub state machine. Sockets and HTTP routes call into it; it answers through the
 * DeviceConn / UiConn interfaces. Everything is synchronous (node:sqlite is), so handlers never interleave.
 */
export class HubCore {
  readonly db: HubDb
  readonly identity: HubIdentity
  readonly log: Logger
  readonly version: string
  readonly demo: boolean
  /** Replaceable clock: tests move time forward to exercise brakes and expiry. */
  now: () => number = () => Date.now()
  /**
   * A paired-but-unapproved machine is kept connected this long so an approval lets it in at once; then it
   * is closed with a reconnectable code (the device link runs no liveness timer before `welcome`).
   */
  pendingHoldMs = 60_000
  /**
   * A device socket must answer the challenge this fast. The real client needs one round trip; a short
   * hold keeps anonymous sockets from sitting on handshake slots.
   */
  authTimeoutMs = 2_000
  readonly limits: HubLimits = { ...DEFAULT_HUB_LIMITS }

  readonly devices = new Map<string, DeviceConn>()
  readonly pendingConns = new Map<string, Set<PendingConn>>()
  readonly uis = new Set<UiConn>()
  closed = false

  readonly policy: PolicyService
  readonly directory: Directory
  readonly messaging: Messaging
  readonly delivery: Delivery
  readonly history: History
  readonly meetings: Meetings
  readonly artifacts: Artifacts
  readonly approvals: Approvals
  readonly links: Links
  readonly auth: OperatorAuth
  readonly auditChain: AuditChain
  readonly anonAudit: AnonymousAudit

  private lastStats = ''
  private readonly housekeepers: ((now: number) => void)[] = []

  constructor(opts: HubCoreOptions) {
    this.db = opts.db
    this.identity = opts.identity
    this.log = opts.logger
    this.version = opts.version
    this.demo = opts.demo
    this.policy = new PolicyService(this)
    this.directory = new Directory(this)
    this.messaging = new Messaging(this)
    this.delivery = new Delivery(this)
    this.history = new History(this)
    this.meetings = new Meetings(this)
    this.artifacts = new Artifacts(this)
    this.approvals = new Approvals(this)
    this.links = new Links(this)
    this.auth = new OperatorAuth(this)
    this.auditChain = new AuditChain(this.db, this.log, () => this.closed)
    this.anonAudit = new AnonymousAudit((actor, action, target, detail) =>
      this.audit(actor, action, target, detail),
    )
  }

  // ---------- outbound ----------

  toDevice(deviceId: string, frame: HubToDeviceFrame): boolean {
    const conn = this.devices.get(deviceId)
    if (!conn) return false
    conn.send(frame)
    return true
  }

  toDevices(frame: HubToDeviceFrame): void {
    for (const conn of this.devices.values()) conn.send(frame)
  }

  toUis(frame: HubToUiFrame): void {
    for (const ui of this.uis) ui.send(frame)
  }

  toast(level: 'info' | 'warn' | 'error', text: string): void {
    this.toUis({ t: 'toast', level, text: text.slice(0, 500) })
  }

  audit(actor: string, action: string, target: string | null, detail: Record<string, unknown> = {}): void {
    // Operator rows name the session and address behind them, so two browsers can be told apart.
    if (actor === 'operator') detail = { ...this.auth.auditContext(), ...detail }
    try {
      this.db.appendAudit({ ts: this.now(), actor, action, target, detail })
    } catch (e) {
      // Never let a failed audit write take a request down; the log still records it.
      this.log.error('audit write failed', { action, error: e instanceof Error ? e.message : String(e) })
    }
  }

  // ---------- identity ----------

  hubInfo(): HubInfo {
    return {
      id: this.identity.id,
      name: this.identity.name,
      publicKey: this.identity.publicKey,
      version: this.version,
    }
  }

  /** Operator and system envelopes are signed with the hub key. */
  signEnvelope(unsigned: UnsignedEnvelope): Envelope {
    return { ...unsigned, sig: signObject(this.identity.privateKey, unsigned) }
  }

  // ---------- views ----------

  /** Memoized agentId -> handle lookup for the duration of one operation. */
  handleLookup(): HandleLookup {
    const cache = new Map<string, string | undefined>()
    const machines = new Map<string, string | undefined>()
    return (agentId) => {
      if (cache.has(agentId)) return cache.get(agentId)
      const agent = this.db.getAgent(agentId)
      let handle: string | undefined
      if (agent) {
        if (!machines.has(agent.deviceId))
          machines.set(agent.deviceId, this.db.getDevice(agent.deviceId)?.name)
        const machine = machines.get(agent.deviceId)
        handle = machine ? agentHandle(agent.name, machine) : undefined
      }
      cache.set(agentId, handle)
      return handle
    }
  }

  handleOf(agentId: string): string {
    return this.handleLookup()(agentId) ?? agentId
  }

  /** What operators see of a machine. */
  machineView(d: DeviceRow): MachineInfo {
    return uiMachineInfo(d, this.devices.has(d.id), this.now())
  }

  agentView(a: AgentRow, machineName?: string): AgentInfo {
    const machine = machineName ?? this.db.getDevice(a.deviceId)?.name ?? 'unknown'
    return agentInfo(a, machine, this.policy.defaultLevel())
  }

  /** What operators see of an agent: agentView plus today's token counters. */
  uiAgentView(info: AgentInfo, usage = this.usageToday(info.agentId)): AgentInfo {
    return uiAgentInfo(info, usage.get(info.agentId))
  }

  /** Today's usage counters; empty when they cannot be read (they are informational). */
  usageToday(agentId?: string): Map<string, AgentUsage> {
    try {
      return this.db.usageForDay(localDayKey(this.now()), agentId)
    } catch (e) {
      this.log.error('usage counters are unreadable', { error: e instanceof Error ? e.message : String(e) })
      return new Map()
    }
  }

  meetingView(room: RoomRow): Meeting {
    return meetingView(room, this.db.listMembers(room.id))
  }

  /** Machines other devices may hear from: approved and revoked (so peers can refuse revoked keys). */
  peers(): MachineInfo[] {
    return this.db
      .listDevices()
      .filter((d) => d.status !== 'pending')
      .map((d) => machineInfo(d, this.devices.has(d.id), this.now()))
  }

  broadcastMachine(deviceId: string): void {
    const d = this.db.getDevice(deviceId)
    if (!d) return
    this.toUis({ t: 'machine.update', machine: this.machineView(d) })
    if (d.status !== 'pending') this.toDevices({ t: 'peers', peers: this.peers() })
  }

  broadcastAgent(a: AgentRow): AgentInfo {
    const info = this.agentView(a)
    this.toDevices({ t: 'agent.update', agent: info })
    if (this.uis.size > 0) this.toUis({ t: 'agent.update', agent: this.uiAgentView(info) })
    return info
  }

  broadcastMeeting(room: RoomRow): Meeting {
    const meeting = this.meetingView(room)
    this.toDevices({ t: 'meeting.update', meeting })
    this.toUis({ t: 'meeting.update', meeting })
    return meeting
  }

  /**
   * The welcome, then whatever part of the office did not fit in it as agent.update and meeting.update
   * frames. The office has no size limit (machines x agents x meetings), a frame does.
   */
  welcomeFrames(conn: DeviceConn): HubToDeviceFrame[] {
    const machines = new Map(this.db.listDevices().map((d) => [d.id, d.name]))
    const agents = this.db.listAgents().map((a) => this.agentView(a, machines.get(a.deviceId)))
    const meetings = this.db.listOpenMeetings().map((r) => this.meetingView(r))
    const welcome: Extract<HubToDeviceFrame, { t: 'welcome' }> = {
      t: 'welcome',
      deviceId: conn.deviceId,
      hub: this.hubInfo(),
      peers: this.peers(),
      agents: [],
      meetings: [],
      policy: this.policy.forMachine(conn.info.version),
    }
    const rest: HubToDeviceFrame[] = []
    let budget = WELCOME_BUDGET
    for (const agent of agents) {
      const size = Buffer.byteLength(JSON.stringify(agent)) + 1
      if (size <= budget) {
        welcome.agents.push(agent)
        budget -= size
      } else rest.push({ t: 'agent.update', agent })
    }
    for (const meeting of meetings) {
      const size = Buffer.byteLength(JSON.stringify(meeting)) + 1
      if (size <= budget) {
        welcome.meetings.push(meeting)
        budget -= size
      } else rest.push({ t: 'meeting.update', meeting })
    }
    // Machines mark meetings missing from the welcome as ended; name every open one when some follow later.
    if (welcome.meetings.length < meetings.length) welcome.openMeetings = meetings.map((m) => m.meetingId)
    return [welcome, ...rest]
  }

  snapshot(): HubToUiFrame {
    const devices = this.db.listDevices()
    const machines = new Map(devices.map((d) => [d.id, d.name]))
    const approvals = new Map(this.db.listPendingApprovals().map((a) => [a.approvalId, a]))
    for (const a of this.db.listRecentApprovals(SNAPSHOT_APPROVALS))
      approvals.set(a.approvalId, settledApproval(a))
    const meetings = [
      ...this.db.listOpenMeetings(),
      ...this.db.listRecentEndedMeetings(SNAPSHOT_ENDED_MEETINGS),
    ].map((r) => this.meetingView(r))
    const usage = this.usageToday()
    return {
      t: 'snapshot',
      hub: this.hubInfo(),
      machines: devices.map((d) => this.machineView(d)),
      agents: this.db
        .listAgents()
        .map((a) => this.uiAgentView(this.agentView(a, machines.get(a.deviceId)), usage)),
      meetings,
      approvals: [...approvals.values()].sort((a, b) => a.createdAt - b.createdAt),
      messages: this.history.recent(),
      artifacts: this.db.listArtifacts(SNAPSHOT_ARTIFACTS),
      links: this.links.list(),
      policy: this.policy.get(),
      stats: this.stats(this.now()),
      demo: this.demo,
    }
  }

  stats(now: number): Stats {
    let tokensToday = 0
    try {
      tokensToday = this.db.tokensForDay(localDayKey(now))
    } catch (e) {
      this.log.error('usage counters are unreadable', { error: e instanceof Error ? e.message : String(e) })
    }
    return {
      machinesOnline: this.devices.size,
      agentsOnline: this.db.countOnlineAgents(),
      activeMeetings: this.db.countOpenMeetings(),
      messagesToday: this.db.countMessagesSince(startOfLocalDay(now)),
      tokensToday,
    }
  }

  // ---------- inbound ----------

  /** Returns the `ok` payload (undefined for none) or throws OfficematesError. */
  handleDeviceFrame(conn: DeviceConn, frame: DeviceToHubFrame): unknown {
    const now = this.now()
    const deviceId = conn.deviceId
    switch (frame.t) {
      case 'auth':
        throw new OfficematesError('bad_request', 'already authenticated')
      case 'ping':
        conn.send({ t: 'pong' })
        return undefined
      case 'agent.upsert':
        return { agent: this.directory.upsertAgent(deviceId, frame.agent, now) }
      case 'agent.remove':
        this.directory.removeAgent(deviceId, frame.agentId, now)
        return undefined
      case 'agent.status':
        this.directory.setStatus(deviceId, frame.agentId, frame.status, now)
        return undefined
      case 'usage':
        this.directory.addUsage(deviceId, frame.agentId, frame.delta, now)
        return undefined
      case 'msg.send':
        return this.messaging.agentSend(deviceId, frame.envelope, now)
      case 'msg.ack':
        this.delivery.ack(deviceId, frame.ids, now)
        return undefined
      case 'meeting.start':
        return {
          meeting: this.meetings.start(deviceId, frame.by, frame.topic, frame.agenda, frame.invite, now),
        }
      case 'meeting.join':
        return { meeting: this.meetings.join(deviceId, frame.meetingId, frame.agentId, now) }
      case 'meeting.leave':
        return { meeting: this.meetings.leave(deviceId, frame.meetingId, frame.agentId, now) }
      case 'meeting.end':
        return { meeting: this.meetings.endByAgent(deviceId, frame.meetingId, frame.by, frame.summary, now) }
      case 'artifact.put':
        return { artifact: this.artifacts.put(deviceId, frame, now) }
      case 'artifact.get':
        return this.artifacts.get(frame.name, frame.version)
      case 'approval.request':
        return { approval: this.approvals.request(deviceId, frame.approval, now) }
      case 'approval.cancel':
        this.approvals.cancel(deviceId, frame.approvalId, now)
        return undefined
      case 'approval.waiting':
        this.approvals.reconcile(deviceId, frame.ids, now)
        return undefined
    }
  }

  /**
   * Returns the id of what the frame created, if anything. Throws OfficematesError, which the UI socket
   * passes on to that operator.
   */
  handleUiFrame(frame: UiToHubFrame): string | undefined {
    const now = this.now()
    switch (frame.t) {
      case 'ping':
        return undefined
      case 'operator.say':
        return this.operatorSay(frame, now)
      case 'meeting.start':
        return this.meetings.startByOperator(frame.topic, frame.agenda, frame.invite, now).meetingId
      case 'agent.rename':
        this.directory.renameAgent(frame.agentId, frame.name)
        return undefined
      case 'agent.forget':
        this.directory.forgetOffline(frame.agentId, now)
        return undefined
      case 'approval.decide':
        this.approvals.decide(frame.approvalId, frame.decision, now)
        return undefined
      case 'meeting.end':
        this.meetings.endByOperator(frame.meetingId, now)
        return undefined
      case 'meeting.resume':
        this.meetings.resume(frame.meetingId, now)
        return undefined
      case 'control':
        this.policy.setPaused(frame.action === 'pause', now)
        return undefined
      case 'policy.set':
        this.policy.patch(frame.patch)
        return undefined
      case 'agent.level':
        this.policy.setAgentLevel(frame.agentId, frame.level)
        return undefined
    }
  }

  private operatorSay(frame: Extract<UiToHubFrame, { t: 'operator.say' }>, now: number): string {
    const opts: SayOptions = {}
    if (frame.recipients) opts.recipients = frame.recipients
    if (frame.replyTo !== undefined) opts.replyTo = frame.replyTo
    const { envelope } = this.messaging.operatorSay(frame.to, frame.text, now, opts)
    const recipients = this.db.operatorRecipients([envelope.id], RECIPIENTS_MAX).get(envelope.id) ?? []
    this.audit('operator', 'operator.say', targetId(frame.to), {
      to: frame.to.kind,
      messageId: envelope.id,
      textSha256: sha256Hex(envelope.text),
      recipients: recipients.map((r) => r.agentId),
      ...(envelope.replyTo !== undefined ? { replyTo: envelope.replyTo } : {}),
    })
    return envelope.id
  }

  // ---------- timers ----------

  /** Everything the 5 s ticker does. Each step is exposed separately for tests. */
  tick(now: number = this.now()): void {
    if (this.closed) return
    const steps: [string, () => void][] = [
      ['meetings', () => this.meetings.checkTimers(now)],
      ['approvals', () => this.approvals.expire(now)],
      ['deliveries', () => this.delivery.checkStalled(now)],
      ['links', () => this.links.tick()],
      ['heartbeats', () => this.checkHeartbeats(now)],
      ['sessions', () => this.checkSessions(now)],
      ['stats', () => this.pushStats(now)],
      ['housekeeping', () => this.housekeeping(now)],
    ]
    for (const [name, step] of steps) {
      try {
        step()
      } catch (e) {
        this.log.error('ticker step failed', {
          step: name,
          error: e instanceof Error ? e.message : String(e),
        })
      }
    }
  }

  /** Devices must send something (ping every 25 s) at least once a minute. */
  checkHeartbeats(now: number, timeoutMs = 60_000): void {
    for (const conn of [...this.devices.values()]) {
      if (now - conn.lastFrameAt > timeoutMs) conn.close(CLOSE.timeout, 'heartbeat timeout')
    }
  }

  /** Closes operator sockets whose session was logged out, expired or wiped by a token rotation. */
  checkSessions(now: number): void {
    for (const ui of [...this.uis]) {
      const s = this.db.getSession(ui.sessionHash)
      if (!s || s.expiresAt <= now) ui.close(CLOSE.unauthorized, 'session ended')
    }
  }

  pushStats(now: number): void {
    if (this.uis.size === 0) return
    const stats = this.stats(now)
    const key = JSON.stringify(stats)
    if (key === this.lastStats) return
    this.lastStats = key
    this.toUis({ t: 'stats', stats })
  }

  private housekeepingAt = 0

  /** Runs `fn` with every housekeeping pass (parts that live outside the core, such as the device sockets). */
  addHousekeeper(fn: (now: number) => void): void {
    this.housekeepers.push(fn)
  }

  /** Every 10 minutes (or now, when forced): expiry, retention, limiter memory, audit summaries. */
  housekeeping(now: number, force = false): void {
    if (!force && now - this.housekeepingAt < 10 * 60_000) return
    this.housekeepingAt = now
    this.db.pruneSessions(now)
    this.db.pruneInvites(now - 24 * 60 * 60_000)
    this.directory.prune(now)
    this.messaging.prune(now)
    this.artifacts.prune(now)
    this.approvals.prune(now)
    this.auth.prune(now)
    this.anonAudit.flush(now)
    for (const fn of this.housekeepers) {
      try {
        fn(now)
      } catch (e) {
        this.log.error('housekeeping step failed', { error: e instanceof Error ? e.message : String(e) })
      }
    }
    this.auditChain.catchUp()
    this.auditChain.checkpoint(this.identity.id, this.identity.privateKey)
  }
}
