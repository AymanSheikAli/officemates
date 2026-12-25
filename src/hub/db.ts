import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson } from '../shared/canonical'
import { OfficematesError } from '../shared/errors'
import type {
  AgentStatus,
  AgentUsage,
  Approval,
  ArtifactMeta,
  Envelope,
  Level,
  LocalPolicy,
  MessageRecipient,
  UsageDelta,
} from '../shared/protocol'
import { AUDIT_GENESIS, type AuditRecord, auditHash, type ChainCheck, verifyAuditRows } from './audit'
import { DbConnection } from './db-connection'
import { giveUpMail } from './db-give-up'
import {
  type AgentRow,
  type ArtifactOwner,
  type ArtifactRecord,
  type AuditInput,
  type DeliveryCounts,
  type DeliveryCursor,
  type DeviceRow,
  type InviteRow,
  json,
  type LoginLinkRow,
  type MeetingEndReason,
  type MemberRow,
  num,
  optJson,
  optNum,
  optStr,
  type Party,
  partyPath,
  type RoomRow,
  type RoomStatus,
  type SessionRow,
  type StalledDelivery,
  type StoredMessage,
  statusJson,
  str,
  toAgent,
  toApproval,
  toArtifactMeta,
  toAudit,
  toDevice,
  toInvite,
  toLoginLink,
  toMember,
  toRecipient,
  toRoom,
  toSession,
  toStoredMessage,
  type UndeliveredMessage,
  type UndeliveredPageItem,
} from './db-rows'
import { getMeta, migrate, setMeta } from './db-schema'
import { databaseClass } from './sqlite'
import { TEAM_DM_KEY } from './team'

export * from './db-rows'

export const DB_FILE = 'hub.db'

/** Number.MAX_SAFE_INTEGER, inlined into SQL. */
const MAX_SAFE = 9007199254740991

export function dbPath(dataDir: string): string {
  return join(dataDir, DB_FILE)
}

/** The hub's database: one method per question the hub asks. */
export class HubDb extends DbConnection {
  /** Called with the newest audit row this connection appended, once it is committed. */
  onAuditAppended: ((head: { seq: number; hash: string }) => void) | undefined
  private pendingAuditHead: { seq: number; hash: string } | undefined

  private constructor(db: DatabaseSync, path: string) {
    super(db, path)
  }

  /**
   * Opens (and migrates) the hub database. `create: false` refuses to create a missing database,
   * which is what CLI helpers want when they act on an existing hub.
   */
  static open(dataDir: string, opts: { create: boolean }): HubDb {
    const path = dbPath(dataDir)
    const isNew = !existsSync(path)
    if (isNew && !opts.create) {
      throw new OfficematesError('not_found', `there is no office in ${dataDir} (start one there first)`)
    }
    if (isNew) mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const Database = databaseClass()
    const hubDb = new HubDb(new Database(path), path)
    try {
      hubDb.configure()
      migrate(hubDb)
    } catch (e) {
      hubDb.close()
      throw e
    }
    return hubDb
  }

  protected override onTransactionEnd(committed: boolean): void {
    const head = this.pendingAuditHead
    this.pendingAuditHead = undefined
    if (committed && head) this.onAuditAppended?.(head)
  }

  // ---------- meta ----------

  getMeta(key: string): string | undefined {
    return getMeta(this, key)
  }

  setMeta(key: string, value: string): void {
    setMeta(this, key, value)
  }

  // ---------- devices ----------

  getDevice(id: string): DeviceRow | undefined {
    const r = this.get('SELECT * FROM devices WHERE id = $id', { id })
    return r ? toDevice(r) : undefined
  }

  getDeviceByPublicKey(publicKey: string): DeviceRow | undefined {
    const r = this.get('SELECT * FROM devices WHERE public_key = $publicKey', { publicKey })
    return r ? toDevice(r) : undefined
  }

  listDevices(): DeviceRow[] {
    return this.all('SELECT * FROM devices ORDER BY created_at, id').map(toDevice)
  }

  /** Machine names stay unique among devices that are not revoked. */
  deviceNameTaken(name: string, exceptId: string | null): boolean {
    return !!this.get(
      `SELECT 1 FROM devices WHERE name = $name AND status != 'revoked' AND ($exceptId IS NULL OR id != $exceptId)`,
      { name, exceptId },
    )
  }

  insertDevice(d: DeviceRow): void {
    this.run(
      `INSERT INTO devices (id, name, public_key, fingerprint, hostname, platform, status, version, created_at,
         approved_at, revoked_at, last_seen_at)
       VALUES ($id, $name, $publicKey, $fingerprint, $hostname, $platform, $status, $version, $createdAt,
         $approvedAt, $revokedAt, $lastSeenAt)`,
      {
        id: d.id,
        name: d.name,
        publicKey: d.publicKey,
        fingerprint: d.fingerprint,
        hostname: d.hostname,
        platform: d.platform,
        status: d.status,
        version: d.version,
        createdAt: d.createdAt,
        approvedAt: d.approvedAt,
        revokedAt: d.revokedAt,
        lastSeenAt: d.lastSeenAt,
      },
    )
  }

  approveDevice(id: string, now: number): boolean {
    return (
      this.run(
        `UPDATE devices SET status = 'approved', approved_at = $now WHERE id = $id AND status = 'pending'`,
        { id, now },
      ) === 1
    )
  }

  revokeDevice(id: string, now: number): boolean {
    return (
      this.run(
        `UPDATE devices SET status = 'revoked', revoked_at = $now WHERE id = $id AND status != 'revoked'`,
        {
          id,
          now,
        },
      ) === 1
    )
  }

  renameDevice(id: string, name: string): void {
    this.run('UPDATE devices SET name = $name WHERE id = $id', { id, name })
  }

  touchDevice(id: string, now: number, info?: { version: string; hostname: string; platform: string }): void {
    if (info) {
      this.run(
        `UPDATE devices SET last_seen_at = $now, version = $version, hostname = $hostname, platform = $platform
         WHERE id = $id`,
        { id, now, version: info.version, hostname: info.hostname, platform: info.platform },
      )
    } else {
      this.run('UPDATE devices SET last_seen_at = $now WHERE id = $id', { id, now })
    }
  }

  // ---------- invites ----------

  insertInvite(i: {
    id: string
    codeHash: string
    createdAt: number
    expiresAt: number
    autoApprove: boolean
    createdBy: string
  }) {
    this.run(
      `INSERT INTO invites (id, code_hash, created_at, expires_at, used_at, used_by, auto_approve, created_by)
       VALUES ($id, $codeHash, $createdAt, $expiresAt, NULL, NULL, $autoApprove, $createdBy)`,
      {
        id: i.id,
        codeHash: i.codeHash,
        createdAt: i.createdAt,
        expiresAt: i.expiresAt,
        autoApprove: i.autoApprove ? 1 : 0,
        createdBy: i.createdBy,
      },
    )
  }

  getInvite(codeHash: string): InviteRow | undefined {
    const r = this.get('SELECT * FROM invites WHERE code_hash = $codeHash', { codeHash })
    return r ? toInvite(r) : undefined
  }

  /** Invites that can still be used, newest first. */
  listOpenInvites(now: number): InviteRow[] {
    return this.all(
      'SELECT * FROM invites WHERE used_at IS NULL AND expires_at > $now ORDER BY created_at DESC',
      { now },
    ).map(toInvite)
  }

  /** Deletes an unused invite; false when there is none with that id (or it was used). */
  deleteOpenInvite(id: string): boolean {
    return this.run('DELETE FROM invites WHERE id = $id AND used_at IS NULL', { id }) === 1
  }

  /** Deletes every unused invite, expired ones included. Returns how many could still have been used. */
  deleteOpenInvites(now: number): number {
    return this.tx(() => {
      const live = num(
        this.get('SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND expires_at > $now', { now })?.n,
      )
      this.run('DELETE FROM invites WHERE used_at IS NULL')
      return live
    })
  }

  /** Single use, race-safe: only one caller can flip used_at. */
  useInvite(codeHash: string, now: number, deviceId: string): boolean {
    return (
      this.run(
        `UPDATE invites SET used_at = $now, used_by = $deviceId
         WHERE code_hash = $codeHash AND used_at IS NULL AND expires_at > $now`,
        { codeHash, now, deviceId },
      ) === 1
    )
  }

  pruneInvites(before: number): void {
    this.run('DELETE FROM invites WHERE expires_at < $before', { before })
  }

  // ---------- agents ----------

  getAgent(id: string): AgentRow | undefined {
    const r = this.get('SELECT * FROM agents WHERE id = $id', { id })
    return r ? toAgent(r) : undefined
  }

  agentNameTaken(deviceId: string, name: string, exceptId: string): boolean {
    return !!this.get(
      'SELECT 1 FROM agents WHERE device_id = $deviceId AND name = $name AND id != $exceptId',
      {
        deviceId,
        name,
        exceptId,
      },
    )
  }

  /** Agents whose machine is not revoked. */
  listAgents(): AgentRow[] {
    return this.all(
      `SELECT a.* FROM agents a JOIN devices d ON d.id = a.device_id
       WHERE d.status != 'revoked' ORDER BY a.device_id, a.seat`,
    ).map(toAgent)
  }

  listAgentsByDevice(deviceId: string): AgentRow[] {
    return this.all('SELECT * FROM agents WHERE device_id = $deviceId ORDER BY seat', { deviceId }).map(
      toAgent,
    )
  }

  countAgentsByDevice(deviceId: string): number {
    return num(this.get('SELECT COUNT(*) AS n FROM agents WHERE device_id = $deviceId', { deviceId })?.n)
  }

  /** The machine's offline agent seen longest ago. */
  oldestOfflineAgent(deviceId: string): AgentRow | undefined {
    const r = this.get(
      `SELECT * FROM agents WHERE device_id = $deviceId AND online = 0
       ORDER BY last_seen_at, created_at LIMIT 1`,
      { deviceId },
    )
    return r ? toAgent(r) : undefined
  }

  /** The operator's rename. `renamedFrom` keeps the names a machine that was away may still use. */
  renameAgent(id: string, name: string, renamedFrom: readonly string[]): void {
    this.run('UPDATE agents SET name = $name, renamed_from_json = $renamedFrom WHERE id = $id', {
      id,
      name,
      renamedFrom: renamedFrom.length > 0 ? JSON.stringify(renamedFrom) : null,
    })
  }

  /** Names the operator replaced since the agent's machine last registered it. */
  agentRenamedFrom(id: string): string[] {
    const r = this.get('SELECT renamed_from_json FROM agents WHERE id = $id', { id })
    return optJson<string[]>(r?.renamed_from_json) ?? []
  }

  deleteAgent(id: string): void {
    this.run('DELETE FROM agents WHERE id = $id', { id })
  }

  usedSeats(deviceId: string): number[] {
    return this.all('SELECT seat FROM agents WHERE device_id = $deviceId ORDER BY seat', { deviceId }).map(
      (r) => num(r.seat),
    )
  }

  upsertAgent(a: AgentRow): void {
    this.run(
      `INSERT INTO agents (id, device_id, name, role, vendor, mode, cwd, project, model, tools, seat, level,
         created_at, last_seen_at, online, status_json)
       VALUES ($id, $deviceId, $name, $role, $vendor, $mode, $cwd, $project, $model, $tools, $seat, $level,
         $createdAt, $lastSeenAt, $online, $status)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, role = excluded.role, vendor = excluded.vendor,
         mode = excluded.mode, cwd = excluded.cwd, project = excluded.project, model = excluded.model,
         tools = excluded.tools, last_seen_at = excluded.last_seen_at, online = excluded.online,
         status_json = excluded.status_json`,
      {
        id: a.id,
        deviceId: a.deviceId,
        name: a.name,
        role: a.role,
        vendor: a.vendor,
        mode: a.mode,
        cwd: a.cwd,
        project: a.project,
        model: a.model,
        tools: a.tools ? 1 : 0,
        seat: a.seat,
        level: a.level,
        createdAt: a.createdAt,
        lastSeenAt: a.lastSeenAt,
        online: a.online ? 1 : 0,
        status: statusJson(a.status),
      },
    )
  }

  setAgentStatus(id: string, status: AgentStatus, online: boolean, now: number): void {
    this.run(
      'UPDATE agents SET status_json = $status, online = $online, last_seen_at = $now WHERE id = $id',
      {
        id,
        status: statusJson(status),
        online: online ? 1 : 0,
        now,
      },
    )
  }

  /** Marks the device's online agents offline and returns them. */
  setDeviceAgentsOffline(deviceId: string, now: number): AgentRow[] {
    const changed = this.all('SELECT * FROM agents WHERE device_id = $deviceId AND online = 1', {
      deviceId,
    }).map(toAgent)
    const status = statusJson({ state: 'offline', since: now })
    this.run(
      'UPDATE agents SET online = 0, status_json = $status WHERE device_id = $deviceId AND online = 1',
      {
        deviceId,
        status,
      },
    )
    return changed.map((a) => ({ ...a, online: false, status: { state: 'offline', since: now } }))
  }

  /** At startup no device is connected yet. */
  setAllAgentsOffline(now: number): void {
    this.run('UPDATE agents SET online = 0, status_json = $status WHERE online = 1', {
      status: statusJson({ state: 'offline', since: now }),
    })
  }

  setAgentLevel(id: string, level: Level | null): void {
    this.run('UPDATE agents SET level = $level WHERE id = $id', { id, level })
  }

  listLevelOverrides(): Record<string, Level> {
    const out: Record<string, Level> = {}
    const rows = this.all(
      `SELECT a.id, a.level FROM agents a JOIN devices d ON d.id = a.device_id
       WHERE a.level IS NOT NULL AND d.status != 'revoked' ORDER BY a.id`,
    )
    for (const r of rows) out[str(r.id)] = str(r.level) as Level
    return out
  }

  countOnlineAgents(): number {
    const r = this.get(
      `SELECT COUNT(*) AS n FROM agents a JOIN devices d ON d.id = a.device_id
       WHERE a.online = 1 AND d.status = 'approved'`,
    )
    return num(r?.n)
  }

  // ---------- rooms ----------

  getRoom(id: string): RoomRow | undefined {
    const r = this.get('SELECT * FROM rooms WHERE id = $id', { id })
    return r ? toRoom(r) : undefined
  }

  getDmRoom(dmKey: string): RoomRow | undefined {
    const r = this.get('SELECT * FROM rooms WHERE dm_key = $dmKey', { dmKey })
    return r ? toRoom(r) : undefined
  }

  insertRoom(room: RoomRow): void {
    this.run(
      `INSERT INTO rooms (id, kind, dm_key, topic, agenda, created_by_json, created_at, status, turns, max_turns,
         deadline, last_message_at, summary, ended_at, end_reason, warned, paused_at, loop_floor)
       VALUES ($id, $kind, $dmKey, $topic, $agenda, $createdBy, $createdAt, $status, $turns, $maxTurns,
         $deadline, $lastMessageAt, $summary, $endedAt, $endReason, $warned, $pausedAt, $loopFloor)`,
      {
        id: room.id,
        kind: room.kind,
        dmKey: room.dmKey,
        topic: room.topic,
        agenda: room.agenda,
        createdBy: JSON.stringify(room.createdBy),
        createdAt: room.createdAt,
        status: room.status,
        turns: room.turns,
        maxTurns: room.maxTurns,
        deadline: room.deadline,
        lastMessageAt: room.lastMessageAt,
        summary: room.summary,
        endedAt: room.endedAt,
        endReason: room.endReason,
        warned: room.warned ? 1 : 0,
        pausedAt: room.pausedAt,
        loopFloor: room.loopFloor,
      },
    )
  }

  /** Meetings that are still running (active or paused by a brake). */
  listOpenMeetings(): RoomRow[] {
    return this.all(
      `SELECT * FROM rooms WHERE kind = 'meeting' AND status IN ('active', 'paused') ORDER BY created_at`,
    ).map(toRoom)
  }

  listRecentEndedMeetings(limit: number): RoomRow[] {
    return this.all(
      `SELECT * FROM rooms WHERE kind = 'meeting' AND status = 'ended' ORDER BY ended_at DESC LIMIT $limit`,
      { limit },
    ).map(toRoom)
  }

  listPausedDmRooms(): RoomRow[] {
    return this.all(`SELECT * FROM rooms WHERE kind = 'dm' AND status = 'paused'`).map(toRoom)
  }

  /** Open meetings started by one agent, by the agents of one machine, or by the operator. */
  countOpenMeetingsBy(by: Party | 'operator'): number {
    const [path, value] = by === 'operator' ? ['$.kind', by] : partyPath(by)
    return num(
      this.get(
        `SELECT COUNT(*) AS n FROM rooms WHERE kind = 'meeting' AND status IN ('active', 'paused')
           AND json_extract(created_by_json, $path) = $value`,
        { path, value },
      )?.n,
    )
  }

  countOpenMeetings(): number {
    return num(
      this.get(`SELECT COUNT(*) AS n FROM rooms WHERE kind = 'meeting' AND status IN ('active', 'paused')`)
        ?.n,
    )
  }

  recordRoomMessage(id: string, now: number, countTurn: boolean): void {
    this.run('UPDATE rooms SET last_message_at = $now, turns = turns + $inc WHERE id = $id', {
      id,
      now,
      inc: countTurn ? 1 : 0,
    })
  }

  setRoomWarned(id: string): void {
    this.run('UPDATE rooms SET warned = 1 WHERE id = $id', { id })
  }

  pauseRoom(id: string, now: number): void {
    this.run(`UPDATE rooms SET status = 'paused', paused_at = $now, loop_floor = $now WHERE id = $id`, {
      id,
      now,
    })
  }

  resumeRoom(id: string, now: number): void {
    this.run(`UPDATE rooms SET status = 'active', paused_at = NULL, loop_floor = $now WHERE id = $id`, {
      id,
      now,
    })
  }

  endRoom(id: string, now: number, reason: MeetingEndReason, summary: string | null): void {
    this.run(
      `UPDATE rooms SET status = 'ended', ended_at = $now, end_reason = $reason,
         summary = COALESCE($summary, summary), paused_at = NULL
       WHERE id = $id`,
      { id, now, reason, summary },
    )
  }

  // ---------- members ----------

  listMembers(roomId: string): MemberRow[] {
    return this.all('SELECT * FROM room_members WHERE room_id = $roomId ORDER BY joined_at, member_id', {
      roomId,
    }).map(toMember)
  }

  /** Adds a member, or brings back one who left. */
  joinRoom(roomId: string, kind: MemberRow['kind'], id: string, now: number): void {
    this.run(
      `INSERT INTO room_members (room_id, member_kind, member_id, joined_at, left_at)
       VALUES ($roomId, $kind, $id, $now, NULL)
       ON CONFLICT (room_id, member_kind, member_id) DO UPDATE SET
         joined_at = CASE WHEN left_at IS NULL THEN joined_at ELSE excluded.joined_at END, left_at = NULL`,
      { roomId, kind, id, now },
    )
  }

  leaveRoom(roomId: string, kind: MemberRow['kind'], id: string, now: number): boolean {
    return (
      this.run(
        `UPDATE room_members SET left_at = $now
         WHERE room_id = $roomId AND member_kind = $kind AND member_id = $id AND left_at IS NULL`,
        { roomId, kind, id, now },
      ) === 1
    )
  }

  isActiveMember(roomId: string, kind: MemberRow['kind'], id: string): boolean {
    return !!this.get(
      `SELECT 1 FROM room_members
       WHERE room_id = $roomId AND member_kind = $kind AND member_id = $id AND left_at IS NULL`,
      { roomId, kind, id },
    )
  }

  /** Current or former member. */
  wasMember(roomId: string, kind: MemberRow['kind'], id: string): boolean {
    return !!this.get(
      'SELECT 1 FROM room_members WHERE room_id = $roomId AND member_kind = $kind AND member_id = $id',
      { roomId, kind, id },
    )
  }

  /** Agent members still in the room, on machines that are not revoked. */
  activeMemberAgents(roomId: string): AgentRow[] {
    return this.all(
      `SELECT a.* FROM room_members m
         JOIN agents a ON a.id = m.member_id
         JOIN devices d ON d.id = a.device_id
       WHERE m.room_id = $roomId AND m.member_kind = 'agent' AND m.left_at IS NULL AND d.status != 'revoked'
       ORDER BY m.joined_at`,
      { roomId },
    ).map(toAgent)
  }

  // ---------- messages and deliveries ----------

  messageExists(id: string): boolean {
    return !!this.get('SELECT 1 FROM messages WHERE id = $id', { id })
  }

  getMessage(id: string): StoredMessage | undefined {
    const r = this.get('SELECT * FROM messages WHERE id = $id', { id })
    return r ? toStoredMessage(r) : undefined
  }

  insertMessage(env: Envelope, roomId: string | null, receivedAt: number): void {
    this.run(
      `INSERT INTO messages (id, room_id, from_json, to_json, type, reply_to, text, artifact_json, redactions_json,
         sig, ts, received_at, from_agent)
       VALUES ($id, $roomId, $from, $to, $type, $replyTo, $text, $artifact, $redactions, $sig, $ts, $receivedAt,
         $fromAgent)`,
      {
        id: env.id,
        roomId,
        from: JSON.stringify(env.from),
        to: JSON.stringify(env.to),
        type: env.type,
        replyTo: env.replyTo ?? null,
        text: env.text,
        artifact: env.artifact ? JSON.stringify(env.artifact) : null,
        redactions: env.redactions ? JSON.stringify(env.redactions) : null,
        sig: env.sig,
        ts: env.ts,
        receivedAt,
        fromAgent: env.from.kind === 'agent' ? env.from.agentId : null,
      },
    )
  }

  listRoomMessages(roomId: string): StoredMessage[] {
    return this.all('SELECT * FROM messages WHERE room_id = $roomId ORDER BY received_at, rowid', {
      roomId,
    }).map(toStoredMessage)
  }

  /** Agent messages in a room after `since` (exclusive), oldest first, at most `limit`. */
  recentAgentMessages(roomId: string, since: number, limit: number): { senderId: string; text: string }[] {
    return this.all(
      `SELECT from_agent, text FROM (
         SELECT rowid AS rid, from_agent, text, received_at FROM messages
         WHERE room_id = $roomId AND from_agent IS NOT NULL AND received_at > $since
         ORDER BY received_at DESC, rowid DESC LIMIT $limit)
       ORDER BY received_at, rid`,
      { roomId, since, limit },
    ).map((r) => ({ senderId: str(r.from_agent), text: str(r.text) }))
  }

  countMessagesSince(since: number): number {
    return num(
      this.get(`SELECT COUNT(*) AS n FROM messages WHERE received_at >= $since AND type != 'system'`, {
        since,
      })?.n,
    )
  }

  /** `team`: the message is in the team chat (indexed apart, so one agent's part of it is found fast). */
  insertDelivery(messageId: string, to: Pick<AgentRow, 'id' | 'deviceId'>, now: number, team: boolean): void {
    this.run(
      `INSERT OR IGNORE INTO deliveries (message_id, device_id, agent_id, created_at, sent_at, acked_at, team_at)
       VALUES ($messageId, $deviceId, $agentId, $now, NULL, NULL, $teamAt)`,
      { messageId, deviceId: to.deviceId, agentId: to.id, now, teamAt: team ? now : null },
    )
  }

  /** The message was addressed to this agent, whatever became of it. */
  hasDelivery(messageId: string, agentId: string): boolean {
    return !!this.get('SELECT 1 FROM deliveries WHERE message_id = $messageId AND agent_id = $agentId', {
      messageId,
      agentId,
    })
  }

  markSent(messageId: string, deviceId: string, now: number): void {
    this.run(
      `UPDATE deliveries SET sent_at = $now
       WHERE message_id = $messageId AND device_id = $deviceId AND acked_at IS NULL`,
      { messageId, deviceId, now },
    )
  }

  /** Also for a message given up in the meantime: the machine had it, and its agent has read it after all. */
  ackDelivery(messageId: string, deviceId: string, now: number): void {
    this.run(
      `UPDATE deliveries SET acked_at = $now, given_up_at = NULL
       WHERE message_id = $messageId AND device_id = $deviceId
         AND (acked_at IS NULL OR given_up_at IS NOT NULL)`,
      { messageId, deviceId, now },
    )
  }

  /**
   * Unacknowledged messages for a device, oldest first, one row per message.
   * onlyUnsent limits to messages never pushed (used when a pause lifts); roomId limits to one room.
   */
  listUndelivered(deviceId: string, opts: { onlyUnsent: boolean; roomId?: string }): UndeliveredMessage[] {
    return this.all(
      `SELECT m.*, r.kind AS room_kind, r.status AS room_status, r.topic AS room_topic
       FROM messages m
         JOIN (SELECT DISTINCT message_id FROM deliveries
               WHERE device_id = $deviceId AND acked_at IS NULL AND ($onlyUnsent = 0 OR sent_at IS NULL)) d
           ON d.message_id = m.id
         LEFT JOIN rooms r ON r.id = m.room_id
       WHERE ($roomId IS NULL OR m.room_id = $roomId)
       ORDER BY m.received_at, m.rowid`,
      { deviceId, onlyUnsent: opts.onlyUnsent ? 1 : 0, roomId: opts.roomId ?? null },
    ).map((r) => ({
      ...toStoredMessage(r),
      roomKind: optStr(r.room_kind) as UndeliveredMessage['roomKind'],
      roomStatus: optStr(r.room_status) as RoomStatus | null,
      roomTopic: optStr(r.room_topic),
    }))
  }

  /**
   * One page of listUndelivered, after a (received_at, rowid) cursor, with the device's recipient agents of
   * each message (the ones still unacknowledged).
   */
  listUndeliveredPage(
    deviceId: string,
    opts: { onlyUnsent: boolean; roomId?: string },
    after: DeliveryCursor | undefined,
    limit: number,
  ): UndeliveredPageItem[] {
    return this.all(
      `SELECT m.rowid AS rid, m.*, d.agents AS recipients_json,
         r.kind AS room_kind, r.status AS room_status, r.topic AS room_topic
       FROM messages m
         JOIN (SELECT message_id, json_group_array(agent_id) AS agents FROM deliveries
               WHERE device_id = $deviceId AND acked_at IS NULL AND ($onlyUnsent = 0 OR sent_at IS NULL)
               GROUP BY message_id) d
           ON d.message_id = m.id
         LEFT JOIN rooms r ON r.id = m.room_id
       WHERE ($roomId IS NULL OR m.room_id = $roomId)
         AND (m.received_at > $afterAt OR (m.received_at = $afterAt AND m.rowid > $afterRowid))
       ORDER BY m.received_at, m.rowid
       LIMIT $limit`,
      {
        deviceId,
        onlyUnsent: opts.onlyUnsent ? 1 : 0,
        roomId: opts.roomId ?? null,
        afterAt: after?.receivedAt ?? -1,
        afterRowid: after?.rowid ?? -1,
        limit,
      },
    ).map((r) => ({
      ...toStoredMessage(r),
      roomKind: optStr(r.room_kind) as UndeliveredMessage['roomKind'],
      roomStatus: optStr(r.room_status) as RoomStatus | null,
      roomTopic: optStr(r.room_topic),
      rowid: num(r.rid),
      recipients: json<string[]>(r.recipients_json),
    }))
  }

  /** Messages still waiting for one agent. */
  countOpenDeliveries(agentId: string): number {
    return num(
      this.get('SELECT COUNT(*) AS n FROM deliveries WHERE agent_id = $agentId AND acked_at IS NULL', {
        agentId,
      })?.n,
    )
  }

  /** Deletes up to `limit` messages received before `before`, with their deliveries. */
  pruneMessages(before: number, limit = 5000): number {
    return this.tx(() => {
      const ids = JSON.stringify(
        this.all('SELECT id FROM messages WHERE received_at < $before ORDER BY received_at LIMIT $limit', {
          before,
          limit,
        }).map((r) => str(r.id)),
      )
      this.run('DELETE FROM deliveries WHERE message_id IN (SELECT value FROM json_each($ids))', { ids })
      return this.run('DELETE FROM messages WHERE id IN (SELECT value FROM json_each($ids))', { ids })
    })
  }

  /** Deletes settled approvals decided (or created) before `before`. */
  pruneApprovals(before: number): number {
    return this.run(
      `DELETE FROM approvals WHERE status != 'pending' AND COALESCE(decided_at, created_at) < $before`,
      { before },
    )
  }

  /**
   * Deletes up to `limit` rooms without messages left: meetings that ended before `before` and DM rooms
   * quiet since then. A DM room comes back on the next message; the team chat always stays.
   */
  pruneRooms(before: number, limit = 5000): number {
    return this.tx(() => {
      const ids = JSON.stringify(
        this.all(
          `SELECT r.id FROM rooms r
           WHERE ((r.kind = 'meeting' AND r.status = 'ended' AND r.ended_at < $before)
                  OR (r.kind = 'dm' AND r.dm_key != '${TEAM_DM_KEY}' AND r.last_message_at < $before))
             AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.room_id = r.id)
           LIMIT $limit`,
          { before, limit },
        ).map((r) => str(r.id)),
      )
      this.run('DELETE FROM room_members WHERE room_id IN (SELECT value FROM json_each($ids))', { ids })
      return this.run('DELETE FROM rooms WHERE id IN (SELECT value FROM json_each($ids))', { ids })
    })
  }

  /** Devices that still have unsent deliveries (optionally for one room). */
  devicesWithUnsent(roomId?: string): string[] {
    return this.all(
      `SELECT DISTINCT d.device_id FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.acked_at IS NULL AND d.sent_at IS NULL AND ($roomId IS NULL OR m.room_id = $roomId)`,
      { roomId: roomId ?? null },
    ).map((r) => str(r.device_id))
  }

  /** Delivery counts for the given messages; messages nobody receives are absent. One given up is stalled for good. */
  deliveryCounts(messageIds: readonly string[]): Map<string, DeliveryCounts> {
    const out = new Map<string, DeliveryCounts>()
    if (messageIds.length === 0) return out
    const rows = this.all(
      `SELECT message_id, COUNT(*) AS recipients,
         SUM(sent_at IS NOT NULL OR (acked_at IS NOT NULL AND given_up_at IS NULL)) AS delivered,
         SUM(acked_at IS NOT NULL AND given_up_at IS NULL) AS acked,
         SUM(given_up_at IS NOT NULL OR (acked_at IS NULL AND stalled_at IS NOT NULL)) AS stalled
       FROM deliveries WHERE message_id IN (SELECT value FROM json_each($ids))
       GROUP BY message_id`,
      { ids: JSON.stringify(messageIds) },
    )
    for (const r of rows) {
      out.set(str(r.message_id), {
        recipients: num(r.recipients),
        delivered: num(r.delivered),
        acked: num(r.acked),
        stalled: num(r.stalled),
      })
    }
    return out
  }

  /** The recipients (at most `max` each) of those of the given messages the operator wrote. */
  operatorRecipients(messageIds: readonly string[], max: number): Map<string, MessageRecipient[]> {
    const out = new Map<string, MessageRecipient[]>()
    if (messageIds.length === 0) return out
    const rows = this.all(
      `SELECT d.message_id, d.agent_id, d.sent_at, d.acked_at, d.stalled_at, d.given_up_at
       FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.message_id IN (SELECT value FROM json_each($ids))
         AND m.from_agent IS NULL AND m.type != 'system'
       ORDER BY d.rowid`,
      { ids: JSON.stringify(messageIds) },
    )
    for (const r of rows) {
      const list = out.get(str(r.message_id)) ?? []
      if (list.length < max) list.push(toRecipient(r))
      out.set(str(r.message_id), list)
    }
    return out
  }

  /**
   * Marks deliveries unacknowledged since `cutoff` (counted from the last push to the machine, else from
   * when the message was stored) as stalled, once each, and returns them. Messages a pause holds on
   * purpose are left alone: every message while the hub is paused, agent messages in a paused room. So are
   * those a linked app was given (`handed_at`).
   */
  markStalledDeliveries(cutoff: number, now: number, paused: boolean, limit = 500): StalledDelivery[] {
    return this.all(
      `UPDATE deliveries SET stalled_at = $now
       WHERE rowid IN (
         SELECT d.rowid FROM deliveries d
           JOIN messages m ON m.id = d.message_id
           LEFT JOIN rooms r ON r.id = m.room_id
         WHERE d.acked_at IS NULL AND d.stalled_at IS NULL AND d.handed_at IS NULL
           AND COALESCE(d.sent_at, d.created_at) <= $cutoff
           AND NOT ($paused = 1 OR (m.from_agent IS NOT NULL AND r.status = 'paused'))
         LIMIT $limit)
       RETURNING message_id, agent_id, device_id, sent_at`,
      { cutoff, now, paused: paused ? 1 : 0, limit },
    ).map((r) => ({
      messageId: str(r.message_id),
      agentId: str(r.agent_id),
      deviceId: str(r.device_id),
      sent: optNum(r.sent_at) !== null,
    }))
  }

  // ---------- artifacts ----------

  nextArtifactVersion(name: string): number {
    return num(
      this.get('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM artifacts WHERE name = $name', { name })?.v,
    )
  }

  insertArtifact(meta: ArtifactMeta, content: Buffer, sig: string): void {
    this.run(
      `INSERT INTO artifacts (name, version, mime, size, sha256, content, by_json, room_id, note, sig, created_at)
       VALUES ($name, $version, $mime, $size, $sha256, $content, $by, $roomId, $note, $sig, $createdAt)`,
      {
        name: meta.name,
        version: meta.version,
        mime: meta.mime,
        size: meta.size,
        sha256: meta.sha256,
        content,
        by: JSON.stringify(meta.by),
        roomId: meta.roomId ?? null,
        note: meta.note ?? null,
        sig,
        createdAt: meta.createdAt,
      },
    )
  }

  getArtifact(name: string, version?: number): ArtifactRecord | undefined {
    const r =
      version === undefined
        ? this.get('SELECT * FROM artifacts WHERE name = $name ORDER BY version DESC LIMIT 1', { name })
        : this.get('SELECT * FROM artifacts WHERE name = $name AND version = $version', { name, version })
    if (!r) return undefined
    const content = r.content instanceof Uint8Array ? Buffer.from(r.content).toString('utf8') : str(r.content)
    return { meta: toArtifactMeta(r), content, sig: str(r.sig) }
  }

  getArtifactMeta(name: string, version: number): ArtifactMeta | undefined {
    const r = this.get(
      `SELECT name, version, mime, size, sha256, by_json, room_id, note, created_at FROM artifacts
       WHERE name = $name AND version = $version`,
      { name, version },
    )
    return r ? toArtifactMeta(r) : undefined
  }

  /** Newest first: everybody's, or those one agent shared. */
  listArtifacts(limit: number, agentId?: string): ArtifactMeta[] {
    return this.all(
      `SELECT name, version, mime, size, sha256, by_json, room_id, note, created_at FROM artifacts
       WHERE $agentId IS NULL OR json_extract(by_json, '$.agentId') = $agentId
       ORDER BY created_at DESC, name, version DESC LIMIT $limit`,
      { limit, agentId: agentId ?? null },
    ).map(toArtifactMeta)
  }

  /** Bytes of stored artifact versions, of one party or of everyone. */
  artifactBytes(by?: Party): number {
    const [path, value] = by ? partyPath(by) : ['$', null]
    return num(
      this.get(
        `SELECT COALESCE(SUM(size), 0) AS n FROM artifacts
         WHERE $value IS NULL OR json_extract(by_json, $path) = $value`,
        { path, value },
      )?.n,
    )
  }

  /**
   * Keeps the newest `keep` versions of every artifact name per uploading machine, or linked app (so one
   * cannot push another's versions out), and never deletes a version a stored message refers to.
   */
  pruneArtifactVersions(keep: number, linkMachineId: string | undefined): number {
    return this.run(
      `DELETE FROM artifacts WHERE rowid IN (
         SELECT v.rid FROM (
           SELECT a.rowid AS rid, a.name AS vname, a.version AS vversion,
             ROW_NUMBER() OVER (
               PARTITION BY a.name, json_extract(a.by_json, '$.deviceId'),
                 CASE json_extract(a.by_json, '$.deviceId') WHEN $linkMachineId
                   THEN json_extract(a.by_json, '$.agentId') END
               ORDER BY a.version DESC) AS rn
           FROM artifacts a) v
         WHERE v.rn > $keep
           AND NOT EXISTS (
             SELECT 1 FROM messages m
             WHERE m.artifact_json IS NOT NULL
               AND json_extract(m.artifact_json, '$.name') = v.vname
               AND json_extract(m.artifact_json, '$.version') = v.vversion))`,
      { keep, linkMachineId: linkMachineId ?? null },
    )
  }

  /** Deletes one version, or every version of a name. */
  deleteArtifacts(name: string, version?: number): number {
    return this.run('DELETE FROM artifacts WHERE name = $name AND ($version IS NULL OR version = $version)', {
      name,
      version: version ?? null,
    })
  }

  listRoomArtifacts(roomId: string): ArtifactMeta[] {
    return this.all(
      `SELECT name, version, mime, size, sha256, by_json, room_id, note, created_at FROM artifacts
       WHERE room_id = $roomId ORDER BY created_at, name, version`,
      { roomId },
    ).map(toArtifactMeta)
  }

  // ---------- artifact owners ----------

  /** Who first shared a name, and whether the operator lets others add versions. */
  getArtifactOwner(name: string): ArtifactOwner | undefined {
    const r = this.get('SELECT * FROM artifact_owners WHERE name = $name', { name })
    if (!r) return undefined
    return {
      deviceId: str(r.device_id),
      agentId: optStr(r.agent_id),
      createdAt: num(r.created_at),
      othersMayAdd: num(r.others_may_add) === 1,
    }
  }

  /** Records the first agent to share a name (no-op when the name already has an owner). */
  claimArtifactName(name: string, by: Pick<AgentRow, 'id' | 'deviceId'>, now: number): void {
    this.run(
      `INSERT OR IGNORE INTO artifact_owners (name, device_id, agent_id, created_at, others_may_add)
       VALUES ($name, $deviceId, $agentId, $now, 0)`,
      { name, deviceId: by.deviceId, agentId: by.id, now },
    )
  }

  setArtifactOthersMayAdd(name: string, allowed: boolean): boolean {
    return (
      this.run('UPDATE artifact_owners SET others_may_add = $allowed WHERE name = $name', {
        name,
        allowed: allowed ? 1 : 0,
      }) === 1
    )
  }

  /** Frees a name once none of its versions is left. */
  releaseArtifactNameIfEmpty(name: string): void {
    this.run(
      `DELETE FROM artifact_owners WHERE name = $name
         AND NOT EXISTS (SELECT 1 FROM artifacts WHERE name = $name)`,
      { name },
    )
  }

  // ---------- what machines report, forgotten agents ----------

  /** Stores the local policy a machine reported (undefined clears it). Returns whether it changed. */
  setDeviceLocalPolicy(id: string, policy: LocalPolicy | undefined): boolean {
    const value = policy ? canonicalJson(policy) : null
    return (
      this.run(
        `UPDATE devices SET local_policy_json = $value
         WHERE id = $id AND local_policy_json IS NOT $value`,
        { id, value },
      ) === 1
    )
  }

  /** The address (per-address limiter key) an approved machine last connected from. */
  setDeviceAddress(id: string, address: string, now: number): void {
    this.run('UPDATE devices SET last_address = $address, last_address_at = $now WHERE id = $id', {
      id,
      address,
      now,
    })
  }

  /** Addresses approved machines connected from since `since`, oldest first. */
  recentDeviceAddresses(since: number): { address: string; at: number }[] {
    return this.all(
      `SELECT last_address, last_address_at FROM devices
       WHERE status = 'approved' AND last_address IS NOT NULL AND last_address_at >= $since
       ORDER BY last_address_at`,
      { since },
    ).map((r) => ({ address: str(r.last_address), at: num(r.last_address_at) }))
  }

  getAgentTombstone(agentId: string): { deviceId: string; removedAt: number } | undefined {
    const r = this.get('SELECT * FROM agent_tombstones WHERE agent_id = $agentId', { agentId })
    return r ? { deviceId: str(r.device_id), removedAt: num(r.removed_at) } : undefined
  }

  /**
   * Forgets an agent: its row goes, a tombstone keeps its id tied to its machine (no other machine may
   * register it again), it leaves the meetings it was still in, and what waited for it is given up. Returns
   * the ids of those messages.
   */
  forgetAgent(id: string, now: number): string[] {
    return this.tx(() => {
      const agent = this.getAgent(id)
      if (!agent) return []
      const unread = giveUpMail(this, id, now)
      this.run(
        `INSERT INTO agent_tombstones (agent_id, device_id, removed_at) VALUES ($id, $deviceId, $now)
         ON CONFLICT (agent_id) DO UPDATE SET removed_at = excluded.removed_at`,
        { id, deviceId: agent.deviceId, now },
      )
      this.run(
        `UPDATE room_members SET left_at = $now
         WHERE member_kind = 'agent' AND member_id = $id AND left_at IS NULL
           AND room_id IN (SELECT id FROM rooms WHERE kind = 'meeting' AND status != 'ended')`,
        { id, now },
      )
      this.run('DELETE FROM agents WHERE id = $id', { id })
      return unread
    })
  }

  // ---------- approvals ----------

  insertApproval(a: Approval): void {
    this.run(
      `INSERT INTO approvals (id, device_id, agent_id, kind, tool, summary, detail, fields_json, complete,
         input_sha256, reasons_json, triggered_by, triggered_by_label, in_window, status, created_at, expires_at)
       VALUES ($id, $deviceId, $agentId, $kind, $tool, $summary, $detail, $fields, $complete,
         $inputSha256, $reasons, $triggeredBy, $triggeredByLabel, $inWindow, $status, $createdAt, $expiresAt)`,
      {
        id: a.approvalId,
        deviceId: a.deviceId,
        agentId: a.agentId,
        kind: a.kind,
        tool: a.tool,
        summary: a.summary,
        detail: a.detail,
        fields: a.fields ? JSON.stringify(a.fields) : null,
        complete: a.complete === undefined ? null : Number(a.complete),
        inputSha256: a.inputSha256 ?? null,
        reasons: JSON.stringify(a.reasons),
        triggeredBy: a.triggeredBy ?? null,
        triggeredByLabel: a.triggeredByLabel ?? null,
        inWindow: a.inWindow ? 1 : null,
        status: a.status,
        createdAt: a.createdAt,
        expiresAt: a.expiresAt,
      },
    )
  }

  getApproval(id: string): Approval | undefined {
    const r = this.get('SELECT * FROM approvals WHERE id = $id', { id })
    return r ? toApproval(r) : undefined
  }

  /** Moves a pending approval to a final state. False when it was no longer pending. */
  settleApproval(
    id: string,
    status: Exclude<Approval['status'], 'pending'>,
    now: number,
    by: string,
  ): boolean {
    return (
      this.run(
        `UPDATE approvals SET status = $status, decided_at = $now, decided_by = $by
         WHERE id = $id AND status = 'pending'`,
        { id, status, now, by },
      ) === 1
    )
  }

  listPendingApprovals(): Approval[] {
    return this.all(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at`).map(toApproval)
  }

  listDuePendingApprovals(now: number): Approval[] {
    return this.all(
      `SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= $now ORDER BY expires_at`,
      {
        now,
      },
    ).map(toApproval)
  }

  listPendingApprovalsForDevice(deviceId: string): Approval[] {
    return this.all(`SELECT * FROM approvals WHERE status = 'pending' AND device_id = $deviceId`, {
      deviceId,
    }).map(toApproval)
  }

  listRecentApprovals(limit: number): Approval[] {
    return this.all('SELECT * FROM approvals ORDER BY created_at DESC LIMIT $limit', { limit }).map(
      toApproval,
    )
  }

  listDecidedApprovalsForDevice(deviceId: string, since: number): Approval[] {
    return this.all(
      `SELECT * FROM approvals WHERE device_id = $deviceId AND status IN ('allowed', 'denied', 'expired')
       AND decided_at >= $since ORDER BY decided_at`,
      { deviceId, since },
    ).map(toApproval)
  }

  // ---------- operator sessions ----------

  insertSession(s: SessionRow): void {
    this.run(
      `INSERT INTO operator_sessions
         (id_hash, sid, created_at, expires_at, last_seen_at, address, user_agent)
       VALUES ($idHash, $sid, $createdAt, $expiresAt, $lastSeenAt, $address, $userAgent)`,
      {
        idHash: s.idHash,
        sid: s.sid,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        lastSeenAt: s.lastSeenAt,
        address: s.address,
        userAgent: s.userAgent,
      },
    )
  }

  getSession(idHash: string): SessionRow | undefined {
    const r = this.get('SELECT * FROM operator_sessions WHERE id_hash = $idHash', { idHash })
    return r ? toSession(r) : undefined
  }

  /** Sessions that have not ended, most recently used first. */
  listSessions(now: number): SessionRow[] {
    return this.all(
      'SELECT * FROM operator_sessions WHERE expires_at > $now ORDER BY last_seen_at DESC, created_at DESC',
      { now },
    ).map(toSession)
  }

  countLiveSessions(now: number): number {
    return num(this.get('SELECT COUNT(*) AS n FROM operator_sessions WHERE expires_at > $now', { now })?.n)
  }

  /**
   * Marks a use: the session then ends `idleMs` from now, but never later than `maxMs` after sign-in.
   * A null address keeps the one recorded.
   */
  touchSession(idHash: string, now: number, maxMs: number, idleMs: number, address: string | null): void {
    this.run(
      `UPDATE operator_sessions SET last_seen_at = $now,
         expires_at = MIN(created_at + $maxMs, $now + $idleMs),
         address = COALESCE($address, address)
       WHERE id_hash = $idHash AND expires_at > $now`,
      { idHash, now, maxMs, idleMs, address },
    )
  }

  deleteSession(idHash: string): void {
    this.run('DELETE FROM operator_sessions WHERE id_hash = $idHash', { idHash })
  }

  /** The session with this public id, if it still exists; returns its row as it was. */
  deleteSessionBySid(sid: string): SessionRow | undefined {
    return this.tx(() => {
      const r = this.get('SELECT * FROM operator_sessions WHERE sid = $sid', { sid })
      if (!r) return undefined
      this.run('DELETE FROM operator_sessions WHERE sid = $sid', { sid })
      return toSession(r)
    })
  }

  /** Every session but one. Returns how many ended. */
  deleteSessionsExcept(idHash: string): number {
    return this.run('DELETE FROM operator_sessions WHERE id_hash != $idHash', { idHash })
  }

  /** Returns how many sessions ended. */
  deleteAllSessions(): number {
    return this.run('DELETE FROM operator_sessions')
  }

  pruneSessions(now: number): void {
    this.run('DELETE FROM operator_sessions WHERE expires_at <= $now', { now })
  }

  // ---------- one-time sign-in links ----------

  insertLoginLink(l: { tokenHash: string; createdAt: number; expiresAt: number; createdBy: string }): void {
    this.run(
      `INSERT INTO login_links (token_hash, created_at, expires_at, created_by, used_at, used_by)
       VALUES ($tokenHash, $createdAt, $expiresAt, $createdBy, NULL, NULL)`,
      { tokenHash: l.tokenHash, createdAt: l.createdAt, expiresAt: l.expiresAt, createdBy: l.createdBy },
    )
  }

  getLoginLink(tokenHash: string): LoginLinkRow | undefined {
    const r = this.get('SELECT * FROM login_links WHERE token_hash = $tokenHash', { tokenHash })
    return r ? toLoginLink(r) : undefined
  }

  /** Single use, race-safe: only one caller can flip used_at, and only before the link expires. */
  useLoginLink(tokenHash: string, now: number, usedBy: string): boolean {
    return (
      this.run(
        `UPDATE login_links SET used_at = $now, used_by = $usedBy
         WHERE token_hash = $tokenHash AND used_at IS NULL AND expires_at > $now`,
        { tokenHash, now, usedBy },
      ) === 1
    )
  }

  countOpenLoginLinks(now: number): number {
    return num(
      this.get('SELECT COUNT(*) AS n FROM login_links WHERE used_at IS NULL AND expires_at > $now', { now })
        ?.n,
    )
  }

  /** Cancels every link that was not used yet. Returns how many could still have been used. */
  cancelOpenLoginLinks(now: number, reason: string): number {
    return this.run(
      `UPDATE login_links SET used_at = $now, used_by = $reason
       WHERE used_at IS NULL AND expires_at > $now`,
      { now, reason },
    )
  }

  pruneLoginLinks(before: number): void {
    this.run('DELETE FROM login_links WHERE expires_at < $before', { before })
  }

  // ---------- audit ----------

  /** Appends to the hash chain. Safe across processes: the read of the chain head happens under the write lock. */
  appendAudit(input: AuditInput): AuditRecord {
    return this.tx(() => {
      const head = this.get('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1')
      const prevHash = head ? str(head.hash) : AUDIT_GENESIS
      const seq = head ? num(head.seq) + 1 : 1
      // Canonical form going in, so verification re-reads exactly what was hashed.
      const detailJson = canonicalJson(input.detail ?? {})
      const entry = {
        seq,
        ts: input.ts,
        actor: input.actor,
        action: input.action,
        target: input.target ?? null,
        detail: JSON.parse(detailJson) as Record<string, unknown>,
      }
      const hash = auditHash(prevHash, entry)
      this.run(
        `INSERT INTO audit (seq, ts, actor, action, target, detail_json, prev_hash, hash)
         VALUES ($seq, $ts, $actor, $action, $target, $detail, $prevHash, $hash)`,
        {
          seq,
          ts: entry.ts,
          actor: entry.actor,
          action: entry.action,
          target: entry.target,
          detail: detailJson,
          prevHash,
          hash,
        },
      )
      this.pendingAuditHead = { seq, hash }
      return { ...entry, prevHash, hash }
    })
  }

  /** Newest first. */
  listAudit(limit: number, before?: number): AuditRecord[] {
    return this.all(
      'SELECT * FROM audit WHERE ($before IS NULL OR seq < $before) ORDER BY seq DESC LIMIT $limit',
      { limit, before: before ?? null },
    ).map(toAudit)
  }

  /** Verifies the whole chain in one go. The hub uses AuditChain instead, which works in steps. */
  verifyAuditChain(): ChainCheck {
    return verifyAuditRows(this.all('SELECT * FROM audit ORDER BY seq').map(toAudit))
  }

  /** Oldest first. */
  auditRowsAfter(seq: number, limit: number): AuditRecord[] {
    return this.all('SELECT * FROM audit WHERE seq > $seq ORDER BY seq LIMIT $limit', { seq, limit }).map(
      toAudit,
    )
  }

  auditRowAt(seq: number): AuditRecord | undefined {
    const r = this.get('SELECT * FROM audit WHERE seq = $seq', { seq })
    return r ? toAudit(r) : undefined
  }

  auditHead(): { seq: number; hash: string } | undefined {
    const r = this.get('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1')
    return r ? { seq: num(r.seq), hash: str(r.hash) } : undefined
  }

  // ---------- usage ----------

  /** Counters stop at Number.MAX_SAFE_INTEGER: node:sqlite refuses to read an INTEGER above 2^53. */
  addUsage(day: string, agentId: string, d: UsageDelta): void {
    this.run(
      `INSERT INTO usage (day, agent_id, input, output, cache_read, cache_write)
       VALUES ($day, $agentId, MIN($input, ${MAX_SAFE}), MIN($output, ${MAX_SAFE}), MIN($cacheRead, ${MAX_SAFE}),
         MIN($cacheWrite, ${MAX_SAFE}))
       ON CONFLICT (day, agent_id) DO UPDATE SET
         input = MIN(MIN(input, ${MAX_SAFE}) + excluded.input, ${MAX_SAFE}),
         output = MIN(MIN(output, ${MAX_SAFE}) + excluded.output, ${MAX_SAFE}),
         cache_read = MIN(MIN(cache_read, ${MAX_SAFE}) + excluded.cache_read, ${MAX_SAFE}),
         cache_write = MIN(MIN(cache_write, ${MAX_SAFE}) + excluded.cache_write, ${MAX_SAFE})`,
      { day, agentId, input: d.input, output: d.output, cacheRead: d.cacheRead, cacheWrite: d.cacheWrite },
    )
  }

  /** Per-agent counters for one day, keyed by agent id. Rows written by an older hub are clamped too. */
  usageForDay(day: string, agentId?: string): Map<string, AgentUsage> {
    const rows = this.all(
      `SELECT agent_id, MIN(input, ${MAX_SAFE}) AS input, MIN(output, ${MAX_SAFE}) AS output,
         MIN(cache_read, ${MAX_SAFE}) AS cache_read, MIN(cache_write, ${MAX_SAFE}) AS cache_write FROM usage
       WHERE day = $day AND ($agentId IS NULL OR agent_id = $agentId)`,
      { day, agentId: agentId ?? null },
    )
    const out = new Map<string, AgentUsage>()
    for (const r of rows) {
      const u = {
        day,
        input: num(r.input),
        output: num(r.output),
        cacheRead: num(r.cache_read),
        cacheWrite: num(r.cache_write),
      }
      const tokens = Math.min(u.input + u.output + u.cacheRead + u.cacheWrite, Number.MAX_SAFE_INTEGER)
      out.set(str(r.agent_id), { ...u, tokens })
    }
    return out
  }

  /** TOTAL() sums in floating point, so no amount of usage makes this throw. */
  tokensForDay(day: string): number {
    const n = num(
      this.get(
        `SELECT TOTAL(MIN(input, ${MAX_SAFE}) + MIN(output, ${MAX_SAFE}) + MIN(cache_read, ${MAX_SAFE})
           + MIN(cache_write, ${MAX_SAFE})) AS n FROM usage WHERE day = $day`,
        { day },
      )?.n,
    )
    return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER)
  }
}
