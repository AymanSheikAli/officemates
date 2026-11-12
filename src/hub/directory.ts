import { z } from 'zod'
import { deviceIdFor, fingerprint, handshakePayload, isPublicKey, verifyBytes } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { NAME_PATTERN, sanitizeName } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import {
  type AgentInfo,
  type AgentStatus,
  type AgentUpsert,
  type DeviceToHubFrame,
  type HubInfo,
  lineText,
  type MachineInfo,
  PublicKeySchema,
  type UsageDelta,
} from '../shared/protocol'
import { type IssuedInvite, issueInvite } from './admin'
import { CLOSE, type DeviceConn, type HubCore, localDayKey, type PendingConn } from './core'
import type { AgentRow, DeviceRow, DeviceStatus } from './db'
import { addressKey } from './http'
import { checkInvite, type InviteOptions, inviteLookupHash } from './invites'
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

type AuthFrame = Extract<DeviceToHubFrame, { t: 'auth' }>

export type AuthOutcome =
  | { kind: 'approved' | 'pending'; device: DeviceRow }
  | { kind: 'reject'; code: 'unauthorized' | 'revoked'; message: string; closeCode: number }

const NAME_MAX = LIMITS.NAME_MAX

/** Appends -2, -3, ... (trimming the base so the result stays a valid name). */
export function uniqueName(desired: string, taken: (name: string) => boolean): string {
  if (!taken(desired)) return desired
  for (let i = 2; i < 10_000; i++) {
    const suffix = `-${i}`
    const base = desired.slice(0, NAME_MAX - suffix.length).replace(/[-._]+$/, '')
    const candidate = `${base || 'x'}${suffix}`
    if (NAME_PATTERN.test(candidate) && !taken(candidate)) return candidate
  }
  throw new OfficematesError('conflict', 'could not find a free name')
}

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
    if (!codeHash) throw fail('unauthorized', 'invalid invite code', 'malformed')
    if (!isPublicKey(body.publicKey)) throw fail('bad_request', 'invalid public key', 'bad-key')
    const check = checkInvite(this.db.getInvite(codeHash), now)
    if (!check.ok) {
      if (check.reason === 'unknown') throw fail('unauthorized', 'invalid invite code', 'unknown')
      if (check.reason === 'used') throw fail('expired', 'this invite code was already used', 'used')
      throw fail('expired', 'this invite code has expired; ask for a new one', 'expired')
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
    const name = uniqueName(sanitizeName(body.name, 'machine'), (n) => this.db.deviceNameTaken(n, null))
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
    if (!ok) throw fail('expired', 'this invite code was already used', 'used')
    this.core.audit('anonymous', 'pair.ok', deviceId, { ip, name, status })
    this.core.log.info('device paired', { deviceId, name, status })
    this.core.broadcastMachine(deviceId)
    if (status === 'pending') this.core.toast('info', `New machine '${name}' is waiting for approval.`)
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
    const device = this.requireDevice(deviceId)
    if (device.status === 'revoked') {
      throw new OfficematesError(
        'conflict',
        'a revoked machine cannot be approved; pair it again with a new key',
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
    const device = this.requireDevice(deviceId)
    if (device.status !== 'revoked') {
      this.db.revokeDevice(deviceId, now)
      this.core.audit(actor, 'device.revoke', deviceId, { name: device.name })
      const conn = this.core.devices.get(deviceId)
      if (conn) {
        conn.send({ t: 'error', code: 'revoked', message: 'this machine was revoked by the operator' })
        conn.close(CLOSE.revoked, 'revoked')
      }
      for (const pending of [...(this.core.pendingConns.get(deviceId) ?? [])]) {
        pending.send({ t: 'error', code: 'revoked', message: 'this machine was revoked by the operator' })
        pending.close(CLOSE.revoked, 'revoked')
      }
      for (const a of this.db.setDeviceAgentsOffline(deviceId, now)) this.core.broadcastAgent(a)
      this.core.approvals.cancelForDevice(deviceId, now)
      this.core.broadcastMachine(deviceId)
      this.core.log.info('device revoked', { deviceId })
    }
    return this.core.machineView(this.requireDevice(deviceId))
  }

  rename(deviceId: string, rawName: string, actor: string): MachineInfo {
    const device = this.requireDevice(deviceId)
    const name = sanitizeName(rawName, '')
    if (!name) throw new OfficematesError('bad_request', 'invalid machine name')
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
    if (!d) throw new OfficematesError('not_found', 'unknown machine')
    return d
  }

  // ---------- device connections ----------

  /** Checks a device's handshake answer. The signature is checked before any status is revealed. */
  authenticate(frame: AuthFrame, nonce: string, ip: string): AuthOutcome {
    const now = this.core.now()
    const reject = (reason: string, message: string): AuthOutcome => {
      this.auditAuthFailure(ip, frame.deviceId, reason)
      return { kind: 'reject', code: 'unauthorized', message, closeCode: CLOSE.unauthorized }
    }
    const device = this.db.getDevice(frame.deviceId)
    if (!device) return reject('unknown-device', 'unknown device; pair it again with an invite code')
    if (Math.abs(now - frame.ts) > LIMITS.CLOCK_SKEW_MS) {
      return reject('clock-skew', 'clock skew with the hub is too large; fix the system clock')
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
        message: 'this machine was revoked',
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
    for (const frame of this.core.welcomeFrames(id)) conn.send(frame)
    this.core.messaging.redeliver(id, now)
    this.core.approvals.resendDecisions(id, now)
    this.core.broadcastMachine(id)
    this.core.log.info('device connected', { deviceId: id })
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
      throw new OfficematesError('forbidden', 'agent belongs to another machine')
    return agent
  }

  /** A known agent on a machine that is not revoked. */
  liveAgent(agentId: string): AgentRow {
    const agent = this.db.getAgent(agentId)
    const device = agent ? this.db.getDevice(agent.deviceId) : undefined
    if (!agent || !device || device.status === 'revoked') {
      throw new OfficematesError('not_found', `unknown agent ${agentId}`)
    }
    return agent
  }

  upsertAgent(deviceId: string, u: AgentUpsert, now: number): AgentInfo {
    const existing = this.db.getAgent(u.agentId)
    if (existing && existing.deviceId !== deviceId) {
      throw new OfficematesError('forbidden', 'agent id belongs to another machine')
    }
    if (!existing) this.makeRoomForAgent(deviceId)
    // Names are unique per machine. A clash (another session, or an old id for the same folder) gets a
    // suffix instead of an error so registration never fails; the reply carries the final name.
    const name = uniqueName(u.name, (n) => this.db.agentNameTaken(deviceId, n, u.agentId))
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
      seat: existing?.seat ?? this.freeSeat(deviceId),
      level: existing?.level ?? null,
      createdAt: existing?.createdAt ?? now,
      lastSeenAt: now,
      online: true,
      status:
        existing && existing.status.state !== 'offline' ? existing.status : { state: 'idle', since: now },
    }
    this.db.upsertAgent(row)
    return this.core.broadcastAgent(row)
  }

  /**
   * Every agent of every machine is in each welcome and snapshot, so a machine gets a limited number. At the
   * limit, the machine's least recently seen offline agent is forgotten (its desk freed); with every agent
   * online, a new one is refused.
   */
  private makeRoomForAgent(deviceId: string): void {
    const max = this.core.limits.agentsPerDevice
    for (let n = this.db.countAgentsByDevice(deviceId); n >= max; n--) {
      const oldest = this.db.oldestOfflineAgent(deviceId)
      if (!oldest) {
        throw new OfficematesError(
          'conflict',
          `this machine already has ${max} agents online; stop one before starting another`,
        )
      }
      this.db.deleteAgent(oldest.id)
      this.core.log.info('forgot an old offline agent to make room', { deviceId, agentId: oldest.id })
    }
  }

  /** Smallest seat index not taken by any agent of this machine (desks stay reserved). */
  private freeSeat(deviceId: string): number {
    const used = new Set(this.db.usedSeats(deviceId))
    let seat = 0
    while (used.has(seat)) seat++
    return seat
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
