import { z } from 'zod'
import { deviceIdFor, fingerprint, handshakePayload, isPublicKey, verifyBytes } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { isReservedName, sanitizeName } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import {
  type AgentInfo,
  type AgentStatus,
  type AgentUpsert,
  type DeviceToHubFrame,
  type HubInfo,
  LINK_PLATFORM,
  lineText,
  type MachineInfo,
  PublicKeySchema,
  type UsageDelta,
} from '../shared/protocol'
import { type IssuedInvite, issueInvite } from './admin'
import {
  CLOSE,
  type DeviceConn,
  type DeviceConnInfo,
  type HubCore,
  localDayKey,
  type PendingConn,
} from './core'
import type { AgentRow, DeviceRow, DeviceStatus } from './db'
import { addressKey } from './http'
import { checkInvite, type InviteOptions, inviteLookupHash } from './invites'
import { freeSeat, reservedNameText, uniqueName } from './names'
import { type RateWindow, SlidingWindowLimiter } from './ratelimit'

/** Failed pairing / login attempts allowed per client address. */
export const FAILURE_WINDOWS: readonly RateWindow[] = [
  { windowMs: 60_000, max: 10 },
  { windowMs: 60 * 60_000, max: 50 },
]

export const PairRequestSchema = z
  .object({
    code: z.string().min(1).max(64),
    publicKey: PublicKeySchema,
    name: z.string().min(1).max(100),
    hostname: lineText(255),
    platform: lineText(40),
    version: lineText(40),
  })
  .strict()
export type PairRequestBody = z.infer<typeof PairRequestSchema>

export interface PairResult {
  deviceId: string
  status: 'approved' | 'pending'
  hub: HubInfo
  /** The machine's name in the office: the requested one, made unique (mac -> mac-2). */
  name: string
}

const LINK_PLATFORM_TAKEN = `platform '${LINK_PLATFORM}' is the hub's own machine`

type AuthFrame = Extract<DeviceToHubFrame, { t: 'auth' }>

export type AuthOutcome =
  | { kind: 'approved' | 'pending'; device: DeviceRow }
  | { kind: 'reject'; code: 'unauthorized' | 'revoked'; message: string; closeCode: number }

/** Names remembered from renames the agent's machine has not confirmed yet. */
const FORMER_NAMES_MAX = 10

export class Directory {
  private readonly pairFailures = new SlidingWindowLimiter(FAILURE_WINDOWS)

  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  prune(now: number): void {
    this.pairFailures.prune(now)
  }

  // ---------- invites and pairing ----------

  createInvite(opts: InviteOptions, actor: string): IssuedInvite {
    return issueInvite(this.db, opts, actor, this.core.now())
  }

  /** POST /api/pair. Every failure counts against the caller's address. */
  pair(body: PairRequestBody, ip: string): PairResult {
    const now = this.core.now()
    if (body.platform === LINK_PLATFORM) throw new OfficematesError('bad_request', LINK_PLATFORM_TAKEN)
    const address = addressKey(ip)
    const wait = this.pairFailures.retryAfter(address, now)
    if (wait > 0) {
      throw new OfficematesError('rate_limited', 'too many failed pairing attempts; try again later', {
        retryAfterMs: wait,
      })
    }
    const fail = (
      code: ConstructorParameters<typeof OfficematesError>[0],
      message: string,
      reason: string,
    ) => {
      this.pairFailures.hit(address, now)
      this.core.anonAudit.record('pair.fail', ip, null, { reason, name: body.name.slice(0, 48) }, now)
      return new OfficematesError(code, message)
    }
    const codeHash = inviteLookupHash(body.code)
    if (!codeHash) throw fail('unauthorized', 'this code is not valid', 'malformed')
    if (!isPublicKey(body.publicKey)) throw fail('bad_request', 'invalid public key', 'bad-key')
    const check = checkInvite(this.db.getInvite(codeHash), now)
    if (!check.ok) {
      if (check.reason === 'unknown') throw fail('unauthorized', 'this code is not valid', 'unknown')
      if (check.reason === 'used') throw fail('expired', 'this code was already used', 'used')
      throw fail('expired', 'this code has expired', 'expired')
    }
    const deviceId = deviceIdFor(body.publicKey)
    if (this.db.getDeviceByPublicKey(body.publicKey) || this.db.getDevice(deviceId)) {
      throw fail(
        'conflict',
        'this device key is already registered; generate a new key to pair again',
        'key-reused',
      )
    }
    const invite = this.db.getInvite(codeHash)
    const status: 'approved' | 'pending' = invite?.autoApprove ? 'approved' : 'pending'
    // Reserved names (hub, operator, ...) count as taken: the machine gets a suffixed name instead.
    const name = uniqueName(
      sanitizeName(body.name, 'machine'),
      (n) => isReservedName(n) || this.db.deviceNameTaken(n, null),
    )
    const ok = this.db.tx(() => {
      if (!this.db.useInvite(codeHash, now, deviceId)) return false
      this.db.insertDevice({
        id: deviceId,
        name,
        publicKey: body.publicKey,
        fingerprint: fingerprint(body.publicKey),
        hostname: body.hostname,
        platform: body.platform,
        status,
        version: body.version,
        createdAt: now,
        approvedAt: status === 'approved' ? now : null,
        revokedAt: null,
        lastSeenAt: now,
      })
      return true
    })
    if (!ok) throw fail('expired', 'this code was already used', 'used')
    this.core.audit('anonymous', 'pair.ok', deviceId, { ip, name, status })
    this.core.log.info('device paired', { deviceId, name, status })
    this.core.broadcastMachine(deviceId)
    if (status === 'pending') this.core.toast('info', `'${name}' wants to join the office.`)
    return { deviceId, status, hub: this.core.hubInfo(), name }
  }

  /** GET /api/pair/:deviceId, signed by the device key. */
  pairStatus(deviceId: string, ts: number, sig: string): DeviceStatus {
    const device = this.db.getDevice(deviceId)
    if (!device) throw new OfficematesError('not_found', 'unknown device')
    if (Math.abs(this.core.now() - ts) > LIMITS.CLOCK_SKEW_MS) {
      throw new OfficematesError('unauthorized', 'timestamp outside the allowed window (check the clock)')
    }
    if (!verifyBytes(device.publicKey, handshakePayload.pairStatus(deviceId, ts), sig)) {
      throw new OfficematesError('unauthorized', 'invalid signature')
    }
    return device.status
  }

  // ---------- operator actions ----------

  approve(deviceId: string, actor: string): MachineInfo {
    const device = this.requireRealMachine(deviceId)
    if (device.status === 'revoked') {
      throw new OfficematesError(
        'conflict',
        'a computer that was removed cannot be let in; it has to join again with a new key',
      )
    }
    if (device.status === 'pending') {
      this.db.approveDevice(deviceId, this.core.now())
      this.core.audit(actor, 'device.approve', deviceId, { name: device.name })
      for (const conn of [...(this.core.pendingConns.get(deviceId) ?? [])]) conn.promote()
      this.core.broadcastMachine(deviceId)
    }
    return this.core.machineView(this.requireDevice(deviceId))
  }

  revoke(deviceId: string, actor: string): MachineInfo {
    const now = this.core.now()
    const device = this.requireRealMachine(deviceId)
    if (device.status !== 'revoked') {
      this.db.revokeDevice(deviceId, now)
      this.core.audit(actor, 'device.revoke', deviceId, { name: device.name })
      const conn = this.core.devices.get(deviceId)
      if (conn) {
        conn.send({ t: 'error', code: 'revoked', message: 'this computer was removed from the office' })
        conn.close(CLOSE.revoked, 'revoked')
      }
      for (const pending of [...(this.core.pendingConns.get(deviceId) ?? [])]) {
        pending.send({ t: 'error', code: 'revoked', message: 'this computer was removed from the office' })
        pending.close(CLOSE.revoked, 'revoked')
      }
      for (const a of this.db.setDeviceAgentsOffline(deviceId, now)) this.core.broadcastAgent(a)
      this.core.approvals.cancelForDevice(deviceId, now)
      this.core.delivery.giveUpQueue(deviceId, now)
      this.core.broadcastMachine(deviceId)
      this.core.log.info('device revoked', { deviceId })
    }
    return this.core.machineView(this.requireDevice(deviceId))
  }

  rename(deviceId: string, rawName: string, actor: string): MachineInfo {
    const device = this.requireRealMachine(deviceId)
    const name = sanitizeName(rawName, '')
    if (!name) throw new OfficematesError('bad_request', 'invalid computer name')
    if (isReservedName(name)) {
      throw new OfficematesError('bad_request', reservedNameText(name))
    }
    if (name !== device.name) {
      if (this.db.deviceNameTaken(name, deviceId))
        throw new OfficematesError('conflict', `'${name}' is already used`)
      this.db.renameDevice(deviceId, name)
      this.core.audit(actor, 'device.rename', deviceId, { from: device.name, to: name })
      this.core.broadcastMachine(deviceId)
      // Handles (name@machine) changed for every agent on it.
      for (const a of this.db.listAgentsByDevice(deviceId)) this.core.broadcastAgent(a)
    }
    return this.core.machineView(this.requireDevice(deviceId))
  }

  private requireDevice(deviceId: string): DeviceRow {
    const d = this.db.getDevice(deviceId)
    if (!d) throw new OfficematesError('not_found', 'unknown computer')
    return d
  }

  /** The machine an operator action is for. The hub's own one, which carries the MCP connections, is off limits. */
  requireRealMachine(deviceId: string): DeviceRow {
    const device = this.requireDevice(deviceId)
    if (this.core.links.isLinkMachine(deviceId)) {
      throw new OfficematesError(
        'conflict',
        `The hub runs '${device.name}' itself, for MCP connections. Remove a connection instead.`,
      )
    }
    return device
  }

  // ---------- device connections ----------

  /** Checks a device's handshake answer. The signature is checked before any status is revealed. */
  authenticate(frame: AuthFrame, nonce: string, ip: string): AuthOutcome {
    const now = this.core.now()
    const reject = (reason: string, message: string): AuthOutcome => {
      this.auditAuthFailure(ip, frame.deviceId, reason)
      return { kind: 'reject', code: 'unauthorized', message, closeCode: CLOSE.unauthorized }
    }
    // The hub's own machine never connects from outside, and no other machine may look like it.
    if (frame.platform === LINK_PLATFORM || this.core.links.isLinkMachine(frame.deviceId)) {
      return reject('link-machine', LINK_PLATFORM_TAKEN)
    }
    const device = this.db.getDevice(frame.deviceId)
    if (!device)
      return reject('unknown-device', 'the office does not know this computer; join again with a new code')
    if (Math.abs(now - frame.ts) > LIMITS.CLOCK_SKEW_MS) {
      return reject('clock-skew', 'the clock of this computer is too far off; set it right')
    }
    if (
      !verifyBytes(device.publicKey, handshakePayload.auth(this.core.identity.id, nonce, frame.ts), frame.sig)
    ) {
      return reject('bad-signature', 'authentication failed')
    }
    if (device.status === 'revoked') {
      this.auditAuthFailure(ip, frame.deviceId, 'revoked')
      return {
        kind: 'reject',
        code: 'revoked',
        message: 'this computer was removed from the office',
        closeCode: CLOSE.revoked,
      }
    }
    return { kind: device.status, device }
  }

  private auditAuthFailure(ip: string, deviceId: string, reason: string): void {
    this.core.anonAudit.record('device.auth_fail', ip, deviceId, { reason }, this.core.now())
  }

  addPending(conn: PendingConn): void {
    let set = this.core.pendingConns.get(conn.deviceId)
    if (!set) {
      set = new Set()
      this.core.pendingConns.set(conn.deviceId, set)
    }
    set.add(conn)
  }

  removePending(conn: PendingConn): void {
    const set = this.core.pendingConns.get(conn.deviceId)
    if (!set) return
    set.delete(conn)
    if (set.size === 0) this.core.pendingConns.delete(conn.deviceId)
  }

  /** An approved device finished the handshake: welcome it, then replay what it missed. */
  deviceConnected(conn: DeviceConn): void {
    const now = this.core.now()
    const id = conn.deviceId
    const previous = this.core.devices.get(id)
    this.core.devices.set(id, conn)
    if (previous && previous !== conn) previous.close(CLOSE.replaced, 'replaced by a newer connection')
    this.db.touchDevice(id, now, conn.info)
    this.recordLocalPolicy(id, conn.info)
    for (const frame of this.core.welcomeFrames(conn)) conn.send(frame)
    this.core.delivery.redeliver(id)
    this.core.approvals.resendDecisions(id, now)
    this.core.broadcastMachine(id)
    this.core.log.info('device connected', { deviceId: id })
  }

  /**
   * Keeps what the machine says it enforces on itself (shown in the office; the hub never acts on it).
   * A change is written to the audit log, so a machine that loosened its own settings shows up there.
   */
  private recordLocalPolicy(deviceId: string, info: DeviceConnInfo): void {
    const device = this.db.getDevice(deviceId)
    if (!this.db.setDeviceLocalPolicy(deviceId, info.localPolicy)) return
    this.core.audit('device', 'device.local_policy', deviceId, {
      name: device?.name ?? null,
      before: device?.localPolicy ?? null,
      after: info.localPolicy ?? null,
    })
  }

  deviceDisconnected(conn: DeviceConn): void {
    if (this.core.devices.get(conn.deviceId) !== conn) return
    this.core.devices.delete(conn.deviceId)
    if (this.core.closed || this.db.isClosed) return
    const now = this.core.now()
    this.db.touchDevice(conn.deviceId, now)
    for (const a of this.db.setDeviceAgentsOffline(conn.deviceId, now)) this.core.broadcastAgent(a)
    this.core.broadcastMachine(conn.deviceId)
    this.core.log.info('device disconnected', { deviceId: conn.deviceId })
  }

  // ---------- agents ----------

  /** An agent that belongs to the calling device. */
  ownAgent(deviceId: string, agentId: string): AgentRow {
    const agent = this.db.getAgent(agentId)
    if (!agent) throw new OfficematesError('not_found', `unknown agent ${agentId} (register it first)`)
    if (agent.deviceId !== deviceId)
      throw new OfficematesError('forbidden', 'agent belongs to another computer')
    return agent
  }

  /** A known agent on a machine that is not revoked. */
  liveAgent(agentId: string): AgentRow {
    const agent = this.findLiveAgent(agentId)
    if (!agent) throw new OfficematesError('not_found', `unknown agent ${agentId}`)
    return agent
  }

  private findLiveAgent(agentId: string): AgentRow | undefined {
    const agent = this.db.getAgent(agentId)
    if (!agent || this.db.getDevice(agent.deviceId)?.status === 'revoked') return undefined
    return agent
  }

  /** The agents behind these ids (each once), and the ids that lead to none. */
  liveAgents(agentIds: readonly string[]): { found: AgentRow[]; missing: string[] } {
    const found: AgentRow[] = []
    const missing: string[] = []
    for (const id of new Set(agentIds)) {
      const agent = this.findLiveAgent(id)
      if (agent) found.push(agent)
      else missing.push(id)
    }
    return { found, missing }
  }

  upsertAgent(deviceId: string, u: AgentUpsert, now: number): AgentInfo {
    const existing = this.db.getAgent(u.agentId)
    if (existing && existing.deviceId !== deviceId) {
      throw new OfficematesError('forbidden', 'agent id belongs to another computer')
    }
    if (!existing) {
      // A forgotten agent's id stays tied to its machine: another machine taking it over would receive
      // the messages colleagues still address to it.
      const tombstone = this.db.getAgentTombstone(u.agentId)
      if (tombstone && tombstone.deviceId !== deviceId) {
        throw new OfficematesError('forbidden', 'agent id belongs to another computer')
      }
      this.makeRoomForAgent(deviceId, now)
    }
    // The operator renamed it while its machine was away, and the machine still uses an older name: the
    // operator's stays, and the reply tells the machine.
    const replaced = existing ? this.db.agentRenamedFrom(u.agentId) : []
    const outdated = existing !== undefined && replaced.includes(u.name)
    const name = outdated ? existing.name : this.freeAgentName(deviceId, u)
    const row: AgentRow = {
      id: u.agentId,
      deviceId,
      name,
      role: u.role ?? null,
      vendor: u.vendor,
      mode: u.mode,
      cwd: u.cwd ?? null,
      project: u.project ?? null,
      model: u.model ?? null,
      tools: u.capabilities.tools,
      seat: existing?.seat ?? freeSeat(this.db.usedSeats(deviceId)),
      level: existing?.level ?? null,
      createdAt: existing?.createdAt ?? now,
      lastSeenAt: now,
      online: true,
      status:
        existing && existing.status.state !== 'offline' ? existing.status : { state: 'idle', since: now },
    }
    this.db.upsertAgent(row)
    if (replaced.length > 0 && !outdated) this.db.renameAgent(row.id, name, [])
    return this.core.broadcastAgent(row)
  }

  /**
   * Names are unique per machine. A clash (another session, or an old id for the same folder) gets a suffix
   * instead of an error so registration never fails; the reply carries the final name. Reserved names
   * (operator, hub, ...) count as taken.
   */
  private freeAgentName(deviceId: string, u: AgentUpsert): string {
    return uniqueName(u.name, (n) => isReservedName(n) || this.db.agentNameTaken(deviceId, n, u.agentId))
  }

  /** Operator action. The agent's machine takes the name from the update and keeps it. */
  renameAgent(agentId: string, name: string): AgentInfo {
    const agent = this.liveAgent(agentId)
    if (name === agent.name) return this.core.agentView(agent)
    if (isReservedName(name)) throw new OfficematesError('bad_request', reservedNameText(name))
    if (this.db.agentNameTaken(agent.deviceId, name, agentId)) {
      const machine = this.db.getDevice(agent.deviceId)?.name ?? 'this computer'
      throw new OfficematesError(
        'conflict',
        `Another agent on ${machine} is already called '${name}'. Pick another name.`,
      )
    }
    const former = [...this.db.agentRenamedFrom(agentId), agent.name].filter((n) => n !== name)
    this.db.renameAgent(agentId, name, former.slice(-FORMER_NAMES_MAX))
    this.core.audit('operator', 'agent.rename', agentId, { from: agent.name, to: name })
    const info = this.core.broadcastAgent({ ...agent, name })
    // A link goes by its agent's name.
    if (this.core.links.isLinkMachine(agent.deviceId)) this.core.links.broadcast()
    return info
  }

  /** Operator action: takes an offline agent off the list, until a session of it starts again. */
  forgetOffline(agentId: string, now: number): void {
    const agent = this.db.getAgent(agentId)
    if (!agent) throw new OfficematesError('not_found', 'This agent is not in the office any more.')
    const handle = this.core.handleOf(agentId)
    if (this.core.links.isLinkMachine(agent.deviceId)) {
      throw new OfficematesError('conflict', `${handle} is an MCP connection. Remove the connection instead.`)
    }
    if (agent.online) {
      throw new OfficematesError('conflict', `${handle} is online. End its session first, then remove it.`)
    }
    this.forgetAgent(agent, now)
    this.core.audit('operator', 'agent.forget', agentId, { handle })
  }

  /**
   * Every agent of every machine is in each welcome and snapshot, so a machine gets a limited number. At the
   * limit, the machine's least recently seen offline agent is forgotten (its desk freed); with every agent
   * online, a new one is refused.
   */
  private makeRoomForAgent(deviceId: string, now: number): void {
    const max = this.core.limits.agentsPerDevice
    for (let n = this.db.countAgentsByDevice(deviceId); n >= max; n--) {
      const oldest = this.db.oldestOfflineAgent(deviceId)
      if (!oldest) {
        throw new OfficematesError(
          'conflict',
          `this computer already has ${max} agents online; stop one before starting another`,
        )
      }
      this.core.log.info('forgetting an old offline agent to make room', { deviceId, agentId: oldest.id })
      this.forgetAgent(oldest, now)
    }
  }

  /** Forgets an offline agent: a tombstone keeps its id, and it leaves the meetings it was still in. */
  private forgetAgent(agent: AgentRow, now: number): void {
    const handle = this.core.handleOf(agent.id)
    const unread = this.db.forgetAgent(agent.id, now)
    this.agentForgotten(agent.id, handle, now)
    this.core.delivery.publish(unread)
  }

  /** Tells everybody about an agent the database has already forgotten, and ends meetings it leaves empty. */
  agentForgotten(agentId: string, handle: string, now: number): void {
    this.core.toUis({ t: 'agent.removed', agentId })
    for (const room of this.db.listOpenMeetings()) {
      if (!this.db.wasMember(room.id, 'agent', agentId)) continue
      if (this.db.activeMemberAgents(room.id).length === 0) {
        this.core.meetings.end(room, 'ended', now, {
          notice: `Meeting '${room.topic}' ended: ${handle} was removed from the office and nobody else is in it.`,
        })
      } else {
        this.core.broadcastMeeting(room)
      }
    }
  }

  /** The session went away. The desk stays reserved and messages keep queueing for it. */
  removeAgent(deviceId: string, agentId: string, now: number): void {
    const agent = this.ownAgent(deviceId, agentId)
    const status: AgentStatus = { state: 'offline', since: now }
    this.db.setAgentStatus(agentId, status, false, now)
    this.core.broadcastAgent({ ...agent, online: false, status, lastSeenAt: now })
  }

  setStatus(deviceId: string, agentId: string, status: AgentStatus, now: number): void {
    const agent = this.ownAgent(deviceId, agentId)
    const online = status.state !== 'offline'
    this.db.setAgentStatus(agentId, status, online, now)
    if (online !== agent.online) {
      this.core.broadcastAgent({ ...agent, online, status, lastSeenAt: now })
      return
    }
    this.core.toDevices({ t: 'agent.status', agentId, status })
    this.core.toUis({ t: 'agent.status', agentId, status })
  }

  addUsage(deviceId: string, agentId: string, delta: UsageDelta, now: number): void {
    const agent = this.ownAgent(deviceId, agentId)
    const day = localDayKey(now)
    this.db.addUsage(day, agentId, delta)
    // Per-agent counters are for operators; machines never get them.
    if (this.core.uis.size > 0) {
      const info = this.core.uiAgentView(this.core.agentView(agent), this.db.usageForDay(day, agentId))
      this.core.toUis({ t: 'agent.update', agent: info })
    }
  }
}
