import type { KeyObject } from 'node:crypto'
import { signObject } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import type { Logger } from '../shared/log'
import type {
  AgentInfo,
  AgentUsage,
  DeviceToHubFrame,
  Envelope,
  HubInfo,
  HubToDeviceFrame,
  HubToUiFrame,
  MachineInfo,
  Meeting,
  Stats,
  UiDeliveryFrame,
  UiToHubFrame,
  UnsignedEnvelope,
} from '../shared/protocol'
import { AnonymousAudit } from './anon-audit'
import { Approvals } from './approvals'
import { Artifacts } from './artifacts'
import { AuditChain } from './audit-chain'
import type { AgentRow, DeviceRow, HubDb, RoomRow } from './db'
import { Directory } from './directory'
import { Meetings } from './meetings'
import { Messaging } from './messaging'
import { OperatorAuth } from './operator-auth'
import { PolicyService } from './policy'
import {
  agentHandle,
  agentInfo,
  deliveryStatus,
  type HandleLookup,
  machineInfo,
  meetingView,
  uiAgentInfo,
  uiMessage,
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
} as const

export interface DeviceConnInfo {
  version: string
  hostname: string
  platform: string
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
  /** Opened with `?delivery=1`: also gets UiDeliveryFrame updates. */
  readonly deliveryUpdates: boolean
  send(frame: HubToUiFrame | UiDeliveryFrame): void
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

const SNAPSHOT_MESSAGES = 200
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
  /** Newest versions kept per artifact name. */
  artifactVersionsKept: 10,
  /** Messages (and their delivery records), settled approvals and idle rooms older than this are deleted. */
  messageRetentionMs: 30 * 24 * 60 * 60_000,
}
export type HubLimits = { -readonly [K in keyof typeof DEFAULT_HUB_LIMITS]: number }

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
  /** A device socket must answer the challenge this fast; the real client needs milliseconds. */
  authTimeoutMs = 5_000
  readonly limits: HubLimits = { ...DEFAULT_HUB_LIMITS }

  readonly devices = new Map<string, DeviceConn>()
  readonly pendingConns = new Map<string, Set<PendingConn>>()
  readonly uis = new Set<UiConn>()
  closed = false

  readonly policy: PolicyService
  readonly directory: Directory
  readonly messaging: Messaging
  readonly meetings: Meetings
  readonly artifacts: Artifacts
  readonly approvals: Approvals
  readonly auth: OperatorAuth
  readonly auditChain: AuditChain
  readonly anonAudit: AnonymousAudit

  private lastStats = ''

  constructor(opts: HubCoreOptions) {
    this.db = opts.db
    this.identity = opts.identity
    this.log = opts.logger
    this.version = opts.version
    this.demo = opts.demo
    this.policy = new PolicyService(this)
    this.directory = new Directory(this)
    this.messaging = new Messaging(this)
    this.meetings = new Meetings(this)
    this.artifacts = new Artifacts(this)
    this.approvals = new Approvals(this)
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

  machineView(d: DeviceRow): MachineInfo {
    return machineInfo(d, this.devices.has(d.id), this.now())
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
      .map((d) => this.machineView(d))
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

  /** Sends current delivery states to the operator sockets that asked for live updates. */
  pushDelivery(messageIds: readonly string[]): void {
    if (messageIds.length === 0) return
    const watchers = [...this.uis].filter((u) => u.deliveryUpdates)
    if (watchers.length === 0) return
    const counts = this.db.deliveryCounts([...new Set(messageIds)])
    for (const [id, c] of counts) {
      const delivery = deliveryStatus(c)
      if (!delivery) continue
      const frame: UiDeliveryFrame = { t: 'message.delivery', id, delivery }
      for (const ui of watchers) ui.send(frame)
    }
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
  welcomeFrames(deviceId: string): HubToDeviceFrame[] {
    const machines = new Map(this.db.listDevices().map((d) => [d.id, d.name]))
    const agents = this.db.listAgents().map((a) => this.agentView(a, machines.get(a.deviceId)))
    const meetings = this.db.listOpenMeetings().map((r) => this.meetingView(r))
    const welcome: Extract<HubToDeviceFrame, { t: 'welcome' }> = {
      t: 'welcome',
      deviceId,
      hub: this.hubInfo(),
      peers: this.peers(),
      agents: [],
      meetings: [],
      policy: this.policy.get(),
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
    const handles = this.handleLookup()
    const rooms = new Map<string, RoomRow | undefined>()
    const roomOf = (id: string | null) => {
      if (id === null) return undefined
      if (!rooms.has(id)) rooms.set(id, this.db.getRoom(id))
      return rooms.get(id)
    }
    const approvals = new Map(this.db.listPendingApprovals().map((a) => [a.approvalId, a]))
    for (const a of this.db.listRecentApprovals(SNAPSHOT_APPROVALS)) approvals.set(a.approvalId, a)
    const meetings = [
      ...this.db.listOpenMeetings(),
      ...this.db.listRecentEndedMeetings(SNAPSHOT_ENDED_MEETINGS),
    ].map((r) => this.meetingView(r))
    const usage = this.usageToday()
    const recent = this.db.listRecentMessages(SNAPSHOT_MESSAGES)
    const deliveries = this.db.deliveryCounts(recent.map((m) => m.envelope.id))
    return {
      t: 'snapshot',
      hub: this.hubInfo(),
      machines: devices.map((d) => this.machineView(d)),
      agents: this.db
        .listAgents()
        .map((a) => this.uiAgentView(this.agentView(a, machines.get(a.deviceId)), usage)),
      meetings,
      approvals: [...approvals.values()].sort((a, b) => a.createdAt - b.createdAt),
      messages: recent.map((m) =>
        uiMessage(m, roomOf(m.roomId), handles, deliveryStatus(deliveries.get(m.envelope.id))),
      ),
      artifacts: this.db.listArtifacts(SNAPSHOT_ARTIFACTS),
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
        this.messaging.ack(deviceId, frame.ids, now)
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
    }
  }

  /** Throws OfficematesError; the UI socket turns it into an error toast for that operator. */
  handleUiFrame(frame: UiToHubFrame): void {
    const now = this.now()
    switch (frame.t) {
      case 'ping':
        return
      case 'operator.say':
        this.messaging.operatorSay(frame.to, frame.text, now)
        return
      case 'approval.decide':
        this.approvals.decide(frame.approvalId, frame.decision, now)
        return
      case 'meeting.end':
        this.meetings.endByOperator(frame.meetingId, now)
        return
      case 'meeting.resume':
        this.meetings.resume(frame.meetingId, now)
        return
      case 'control':
        this.policy.setPaused(frame.action === 'pause', now)
        return
      case 'policy.set':
        this.policy.patch(frame.patch)
        return
      case 'agent.level':
        this.policy.setAgentLevel(frame.agentId, frame.level)
        return
    }
  }

  // ---------- timers ----------

  /** Everything the 5 s ticker does. Each step is exposed separately for tests. */
  tick(now: number = this.now()): void {
    if (this.closed) return
    const steps: [string, () => void][] = [
      ['meetings', () => this.meetings.checkTimers(now)],
      ['approvals', () => this.approvals.expire(now)],
      ['deliveries', () => this.messaging.checkStalled(now)],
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
    this.auditChain.catchUp()
    this.auditChain.checkpoint(this.identity.id, this.identity.privateKey)
  }
}
