import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { canonicalJson } from '../shared/canonical'
import { OfficematesError } from '../shared/errors'
import type {
  AgentStatus,
  AgentUsage,
  Approval,
  ApprovalResolution,
  ArtifactMeta,
  Envelope,
  Level,
  Meeting,
  Principal,
  Target,
  UsageDelta,
  Vendor,
} from '../shared/protocol'
import { AUDIT_GENESIS, type AuditRecord, auditHash, type ChainCheck, verifyAuditRows } from './audit'
import { databaseClass } from './sqlite'

// Every SQL statement the hub runs lives in this file.

export const DB_FILE = 'hub.db'
export const SCHEMA_VERSION = 1

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  hostname TEXT NOT NULL,
  platform TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'revoked')),
  version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  approved_at INTEGER,
  revoked_at INTEGER,
  last_seen_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT,
  auto_approve INTEGER NOT NULL,
  created_by TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  name TEXT NOT NULL,
  role TEXT,
  vendor TEXT NOT NULL,
  mode TEXT NOT NULL,
  cwd TEXT,
  project TEXT,
  model TEXT,
  tools INTEGER NOT NULL,
  seat INTEGER NOT NULL,
  level TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  online INTEGER NOT NULL,
  status_json TEXT NOT NULL,
  UNIQUE (device_id, name)
) STRICT;

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'meeting')),
  dm_key TEXT UNIQUE,
  topic TEXT,
  agenda TEXT,
  created_by_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'ended')),
  turns INTEGER NOT NULL DEFAULT 0,
  max_turns INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL,
  summary TEXT,
  ended_at INTEGER,
  end_reason TEXT,
  warned INTEGER NOT NULL DEFAULT 0,
  paused_at INTEGER,
  loop_floor INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS rooms_kind_status ON rooms (kind, status);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  member_kind TEXT NOT NULL CHECK (member_kind IN ('agent', 'operator')),
  member_id TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY (room_id, member_kind, member_id)
) STRICT;
CREATE INDEX IF NOT EXISTS room_members_member ON room_members (member_kind, member_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT REFERENCES rooms(id),
  from_json TEXT NOT NULL,
  to_json TEXT NOT NULL,
  type TEXT NOT NULL,
  reply_to TEXT,
  text TEXT NOT NULL,
  artifact_json TEXT,
  redactions_json TEXT,
  sig TEXT NOT NULL,
  ts INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  from_agent TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS messages_room ON messages (room_id, received_at);
CREATE INDEX IF NOT EXISTS messages_received ON messages (received_at);

CREATE TABLE IF NOT EXISTS deliveries (
  message_id TEXT NOT NULL REFERENCES messages(id),
  device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  acked_at INTEGER,
  stalled_at INTEGER,
  PRIMARY KEY (message_id, agent_id)
) STRICT;
CREATE INDEX IF NOT EXISTS deliveries_device_open ON deliveries (device_id, acked_at);

CREATE TABLE IF NOT EXISTS artifacts (
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  content BLOB NOT NULL,
  by_json TEXT NOT NULL,
  room_id TEXT,
  note TEXT,
  sig TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (name, version)
) STRICT;

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  triggered_by TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status, expires_at);

CREATE TABLE IF NOT EXISTS operator_sessions (
  id_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage (
  day TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, agent_id)
) STRICT;
`

// ---------- row shapes ----------

export type DeviceStatus = 'pending' | 'approved' | 'revoked'
export type RoomStatus = 'active' | 'paused' | 'ended'
export type MeetingEndReason = NonNullable<Meeting['endReason']>

export interface DeviceRow {
  id: string
  name: string
  publicKey: string
  fingerprint: string
  hostname: string
  platform: string
  status: DeviceStatus
  version: string
  createdAt: number
  approvedAt: number | null
  revokedAt: number | null
  lastSeenAt: number
}

export interface InviteRow {
  codeHash: string
  createdAt: number
  expiresAt: number
  usedAt: number | null
  usedBy: string | null
  autoApprove: boolean
  createdBy: string
}

export interface AgentRow {
  id: string
  deviceId: string
  name: string
  role: string | null
  vendor: Vendor
  mode: 'interactive' | 'resident'
  cwd: string | null
  project: string | null
  model: string | null
  tools: boolean
  seat: number
  /** Operator override; null = policy default. */
  level: Level | null
  createdAt: number
  lastSeenAt: number
  online: boolean
  status: AgentStatus
}

export interface RoomRow {
  id: string
  kind: 'dm' | 'meeting'
  dmKey: string | null
  topic: string | null
  agenda: string | null
  createdBy: Principal
  createdAt: number
  status: RoomStatus
  turns: number
  maxTurns: number
  deadline: number
  lastMessageAt: number
  summary: string | null
  endedAt: number | null
  endReason: MeetingEndReason | null
  warned: boolean
  pausedAt: number | null
  /** Loop detection only looks at agent messages received after this time. */
  loopFloor: number
}

export interface MemberRow {
  roomId: string
  kind: 'agent' | 'operator'
  id: string
  joinedAt: number
  leftAt: number | null
}

export interface StoredMessage {
  envelope: Envelope
  roomId: string | null
  receivedAt: number
}

/** Per-message delivery counts (see DeliveryStatus in the protocol). */
export interface DeliveryCounts {
  recipients: number
  delivered: number
  acked: number
  stalled: number
}

/** A delivery that just passed the stall threshold. */
export interface StalledDelivery {
  messageId: string
  agentId: string
  deviceId: string
  sent: boolean
}

export interface UndeliveredMessage extends StoredMessage {
  roomKind: 'dm' | 'meeting' | null
  roomStatus: RoomStatus | null
  roomTopic: string | null
}

export interface DeliveryCursor {
  receivedAt: number
  rowid: number
}

export interface UndeliveredPageItem extends UndeliveredMessage, DeliveryCursor {
  /** The device's agents the message is still waiting for. */
  recipients: string[]
}

export interface ArtifactRecord {
  meta: ArtifactMeta
  content: string
  sig: string
}

export interface SessionRow {
  idHash: string
  createdAt: number
  expiresAt: number
  lastSeenAt: number
}

export interface AuditInput {
  ts: number
  actor: string
  action: string
  target?: string | null
  detail?: Record<string, unknown>
}

type Row = Record<string, unknown>

/** Number.MAX_SAFE_INTEGER, inlined into SQL. */
const MAX_SAFE = 9007199254740991

// ---------- value helpers ----------

const str = (v: unknown): string => (typeof v === 'string' ? v : String(v ?? ''))
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0))
const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const optNum = (v: unknown): number | null => (typeof v === 'number' ? v : null)
const json = <T>(v: unknown): T => JSON.parse(str(v)) as T
const optJson = <T>(v: unknown): T | undefined => (typeof v === 'string' ? (JSON.parse(v) as T) : undefined)

function toDevice(r: Row): DeviceRow {
  return {
    id: str(r.id),
    name: str(r.name),
    publicKey: str(r.public_key),
    fingerprint: str(r.fingerprint),
    hostname: str(r.hostname),
    platform: str(r.platform),
    status: str(r.status) as DeviceStatus,
    version: str(r.version),
    createdAt: num(r.created_at),
    approvedAt: optNum(r.approved_at),
    revokedAt: optNum(r.revoked_at),
    lastSeenAt: num(r.last_seen_at),
  }
}

function toAgent(r: Row): AgentRow {
  return {
    id: str(r.id),
    deviceId: str(r.device_id),
    name: str(r.name),
    role: optStr(r.role),
    vendor: str(r.vendor) as Vendor,
    mode: str(r.mode) as AgentRow['mode'],
    cwd: optStr(r.cwd),
    project: optStr(r.project),
    model: optStr(r.model),
    tools: num(r.tools) === 1,
    seat: num(r.seat),
    level: optStr(r.level) as Level | null,
    createdAt: num(r.created_at),
    lastSeenAt: num(r.last_seen_at),
    online: num(r.online) === 1,
    status: json<AgentStatus>(r.status_json),
  }
}

function toRoom(r: Row): RoomRow {
  return {
    id: str(r.id),
    kind: str(r.kind) as RoomRow['kind'],
    dmKey: optStr(r.dm_key),
    topic: optStr(r.topic),
    agenda: optStr(r.agenda),
    createdBy: json<Principal>(r.created_by_json),
    createdAt: num(r.created_at),
    status: str(r.status) as RoomStatus,
    turns: num(r.turns),
    maxTurns: num(r.max_turns),
    deadline: num(r.deadline),
    lastMessageAt: num(r.last_message_at),
    summary: optStr(r.summary),
    endedAt: optNum(r.ended_at),
    endReason: optStr(r.end_reason) as MeetingEndReason | null,
    warned: num(r.warned) === 1,
    pausedAt: optNum(r.paused_at),
    loopFloor: num(r.loop_floor),
  }
}

function toMember(r: Row): MemberRow {
  return {
    roomId: str(r.room_id),
    kind: str(r.member_kind) as MemberRow['kind'],
    id: str(r.member_id),
    joinedAt: num(r.joined_at),
    leftAt: optNum(r.left_at),
  }
}

function toEnvelope(r: Row): Envelope {
  const env: Envelope = {
    v: 1,
    id: str(r.id),
    ts: num(r.ts),
    from: json<Principal>(r.from_json),
    to: json<Target>(r.to_json),
    type: str(r.type) as Envelope['type'],
    text: str(r.text),
    sig: str(r.sig),
  }
  const replyTo = optStr(r.reply_to)
  if (replyTo !== null) env.replyTo = replyTo
  const artifact = optJson<NonNullable<Envelope['artifact']>>(r.artifact_json)
  if (artifact) env.artifact = artifact
  const redactions = optJson<NonNullable<Envelope['redactions']>>(r.redactions_json)
  if (redactions) env.redactions = redactions
  return env
}

function toStoredMessage(r: Row): StoredMessage {
  return { envelope: toEnvelope(r), roomId: optStr(r.room_id), receivedAt: num(r.received_at) }
}

function toArtifactMeta(r: Row): ArtifactMeta {
  const meta: ArtifactMeta = {
    name: str(r.name),
    version: num(r.version),
    mime: str(r.mime),
    size: num(r.size),
    sha256: str(r.sha256),
    by: json<Principal>(r.by_json),
    createdAt: num(r.created_at),
  }
  const roomId = optStr(r.room_id)
  if (roomId !== null) meta.roomId = roomId
  const note = optStr(r.note)
  if (note !== null) meta.note = note
  return meta
}

function toApproval(r: Row): Approval {
  const a: Approval = {
    approvalId: str(r.id),
    agentId: str(r.agent_id),
    kind: str(r.kind) as Approval['kind'],
    tool: str(r.tool),
    summary: str(r.summary),
    detail: str(r.detail),
    reasons: json<string[]>(r.reasons_json),
    expiresAt: num(r.expires_at),
    deviceId: str(r.device_id),
    status: str(r.status) as Approval['status'],
    createdAt: num(r.created_at),
  }
  const triggeredBy = optStr(r.triggered_by)
  if (triggeredBy !== null) a.triggeredBy = triggeredBy
  const decidedAt = optNum(r.decided_at)
  if (decidedAt !== null) a.decidedAt = decidedAt
  const decidedBy = optStr(r.decided_by)
  if (decidedBy !== null) a.decidedBy = decidedBy
  const resolution = approvalResolution(a)
  if (resolution) a.resolution = resolution
  return a
}

/**
 * Why a settled approval ended. Machines cancel a terminal approval once the user answered the permission
 * prompt in the terminal, and a blocking one when the agent no longer waits for it (turn interrupted,
 * session gone); the hub cancels on its own only when it revokes the machine.
 */
export function approvalResolution(
  a: Pick<Approval, 'kind' | 'status' | 'decidedBy'>,
): ApprovalResolution | undefined {
  switch (a.status) {
    case 'pending':
      return undefined
    case 'allowed':
      return 'allowed by operator'
    case 'denied':
      return 'denied by operator'
    case 'expired':
      return 'expired'
    case 'cancelled':
      if (a.decidedBy === 'system') return 'machine revoked'
      return a.kind === 'terminal' ? 'answered in terminal' : 'withdrawn by agent'
  }
}

function toAudit(r: Row): AuditRecord {
  return {
    seq: num(r.seq),
    ts: num(r.ts),
    actor: str(r.actor),
    action: str(r.action),
    target: optStr(r.target),
    detail: json<Record<string, unknown>>(r.detail_json),
    prevHash: str(r.prev_hash),
    hash: str(r.hash),
  }
}

const statusJson = (s: AgentStatus): string => JSON.stringify(s)

export function dbPath(dataDir: string): string {
  return join(dataDir, DB_FILE)
}

// ---------- database ----------

export class HubDb {
  /** Called with the newest audit row this connection appended, once it is committed. */
  onAuditAppended: ((head: { seq: number; hash: string }) => void) | undefined
  private readonly statements = new Map<string, StatementSync>()
  private depth = 0
  private closed = false
  private pendingAuditHead: { seq: number; hash: string } | undefined

  private constructor(
    private readonly db: DatabaseSync,
    readonly path: string,
  ) {}

  /**
   * Opens (and migrates) the hub database. `create: false` refuses to create a missing database,
   * which is what CLI helpers want when they act on an existing hub.
   */
  static open(dataDir: string, opts: { create: boolean }): HubDb {
    const path = dbPath(dataDir)
    const isNew = !existsSync(path)
    if (isNew && !opts.create) {
      throw new OfficematesError('not_found', `no hub data in ${dataDir} (start the hub there first)`)
    }
    if (isNew) mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const Database = databaseClass()
    const raw = new Database(path)
    const hubDb = new HubDb(raw, path)
    try {
      raw.exec('PRAGMA busy_timeout = 5000')
      raw.exec('PRAGMA journal_mode = WAL')
      raw.exec('PRAGMA synchronous = NORMAL')
      raw.exec('PRAGMA foreign_keys = ON')
      hubDb.restrictPermissions()
      hubDb.migrate()
    } catch (e) {
      raw.close()
      throw e
    }
    return hubDb
  }

  private restrictPermissions(): void {
    // The database holds the hub's private key: owner-only, including the WAL side files.
    for (const suffix of ['', '-wal', '-shm']) {
      const p = this.path + suffix
      try {
        if (existsSync(p)) chmodSync(p, 0o600)
      } catch {
        // Best effort (e.g. a read-only bind mount); the data dir itself is 0700.
      }
    }
  }

  private migrate(): void {
    this.db.exec(SCHEMA)
    // Added after v0.1's first schema. A nullable column is invisible to older builds, so the schema
    // version stays and an older hub still opens this database.
    const hasStalledAt = () =>
      this.all('PRAGMA table_info(deliveries)').some((r) => str(r.name) === 'stalled_at')
    if (!hasStalledAt()) {
      try {
        this.db.exec('ALTER TABLE deliveries ADD COLUMN stalled_at INTEGER')
      } catch (e) {
        // Another process (a CLI command on the same data dir) may have added it a moment ago.
        if (!hasStalledAt()) throw e
      }
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS deliveries_waiting ON deliveries (created_at)
       WHERE acked_at IS NULL AND stalled_at IS NULL`,
    )
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS deliveries_agent_open ON deliveries (agent_id) WHERE acked_at IS NULL',
    )
    const current = this.getMeta('schema_version')
    if (current === undefined) this.setMeta('schema_version', String(SCHEMA_VERSION))
    else if (Number(current) > SCHEMA_VERSION) {
      throw new OfficematesError(
        'conflict',
        `hub database schema v${current} is newer than this build supports`,
      )
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.statements.clear()
    this.db.close()
  }

  get isClosed(): boolean {
    return this.closed
  }

  private q(sql: string): StatementSync {
    let s = this.statements.get(sql)
    if (!s) {
      s = this.db.prepare(sql)
      this.statements.set(sql, s)
    }
    return s
  }

  private get(sql: string, params: Record<string, SQLInputValue> = {}): Row | undefined {
    return this.q(sql).get(params) as Row | undefined
  }

  private all(sql: string, params: Record<string, SQLInputValue> = {}): Row[] {
    return this.q(sql).all(params) as Row[]
  }

  private run(sql: string, params: Record<string, SQLInputValue> = {}): number {
    return Number(this.q(sql).run(params).changes)
  }

  /** Runs fn atomically. Nested calls become savepoints. fn must be synchronous. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      const sp = `sp_${this.depth}`
      this.db.exec(`SAVEPOINT ${sp}`)
      this.depth++
      try {
        const result = fn()
        this.db.exec(`RELEASE ${sp}`)
        return result
      } catch (e) {
        this.db.exec(`ROLLBACK TO ${sp}`)
        this.db.exec(`RELEASE ${sp}`)
        throw e
      } finally {
        this.depth--
      }
    }
    // IMMEDIATE takes the write lock up front, so a CLI process writing at the same time waits
    // (busy_timeout) instead of failing halfway through.
    this.db.exec('BEGIN IMMEDIATE')
    this.depth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      const head = this.pendingAuditHead
      this.pendingAuditHead = undefined
      if (head) this.onAuditAppended?.(head)
      return result
    } catch (e) {
      this.pendingAuditHead = undefined
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Already rolled back by SQLite.
      }
      throw e
    } finally {
      this.depth = 0
    }
  }

  // ---------- meta ----------

  getMeta(key: string): string | undefined {
    const r = this.get('SELECT value FROM meta WHERE key = $key', { key })
    return r ? str(r.value) : undefined
  }

  setMeta(key: string, value: string): void {
    this.run(
      'INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      { key, value },
    )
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
    codeHash: string
    createdAt: number
    expiresAt: number
    autoApprove: boolean
    createdBy: string
  }) {
    this.run(
      `INSERT INTO invites (code_hash, created_at, expires_at, used_at, used_by, auto_approve, created_by)
       VALUES ($codeHash, $createdAt, $expiresAt, NULL, NULL, $autoApprove, $createdBy)`,
      {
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
    if (!r) return undefined
    return {
      codeHash: str(r.code_hash),
      createdAt: num(r.created_at),
      expiresAt: num(r.expires_at),
      usedAt: optNum(r.used_at),
      usedBy: optStr(r.used_by),
      autoApprove: num(r.auto_approve) === 1,
      createdBy: str(r.created_by),
    }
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

  /** Open meetings started by one agent, or by the agents of one machine. */
  countOpenMeetingsBy(by: { agentId: string } | { deviceId: string }): number {
    const [path, value] = 'agentId' in by ? ['$.agentId', by.agentId] : ['$.deviceId', by.deviceId]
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

  /** Most recent messages, returned oldest first. */
  listRecentMessages(limit: number): StoredMessage[] {
    return this.all(
      `SELECT * FROM (SELECT rowid AS rid, * FROM messages ORDER BY received_at DESC, rowid DESC LIMIT $limit)
       ORDER BY received_at, rid`,
      { limit },
    ).map(toStoredMessage)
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

  insertDelivery(messageId: string, deviceId: string, agentId: string, now: number): void {
    this.run(
      `INSERT OR IGNORE INTO deliveries (message_id, device_id, agent_id, created_at, sent_at, acked_at)
       VALUES ($messageId, $deviceId, $agentId, $now, NULL, NULL)`,
      { messageId, deviceId, agentId, now },
    )
  }

  markSent(messageId: string, deviceId: string, now: number): void {
    this.run(
      `UPDATE deliveries SET sent_at = $now
       WHERE message_id = $messageId AND device_id = $deviceId AND acked_at IS NULL`,
      { messageId, deviceId, now },
    )
  }

  ackDelivery(messageId: string, deviceId: string, now: number): void {
    this.run(
      `UPDATE deliveries SET acked_at = $now
       WHERE message_id = $messageId AND device_id = $deviceId AND acked_at IS NULL`,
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

  /** Gives up the agent's `count` oldest waiting messages (marked acked); returns their ids. */
  dropOldestDeliveries(agentId: string, count: number, now: number): string[] {
    return this.all(
      `UPDATE deliveries SET acked_at = $now
       WHERE rowid IN (SELECT rowid FROM deliveries WHERE agent_id = $agentId AND acked_at IS NULL
                       ORDER BY created_at, rowid LIMIT $count)
       RETURNING message_id`,
      { agentId, count, now },
    ).map((r) => str(r.message_id))
  }

  /** The operator gives up everything still queued for a machine; returns the message ids. */
  clearDeviceQueue(deviceId: string, now: number): string[] {
    const ids = this.all(
      'SELECT DISTINCT message_id FROM deliveries WHERE device_id = $deviceId AND acked_at IS NULL',
      { deviceId },
    ).map((r) => str(r.message_id))
    this.run('UPDATE deliveries SET acked_at = $now WHERE device_id = $deviceId AND acked_at IS NULL', {
      deviceId,
      now,
    })
    return ids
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
   * quiet since then. A DM room comes back on the next message.
   */
  pruneRooms(before: number, limit = 5000): number {
    return this.tx(() => {
      const ids = JSON.stringify(
        this.all(
          `SELECT r.id FROM rooms r
           WHERE ((r.kind = 'meeting' AND r.status = 'ended' AND r.ended_at < $before)
                  OR (r.kind = 'dm' AND r.last_message_at < $before))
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

  /** Drops agent messages held in a paused room since it paused (the room is closing). */
  dropHeldDeliveries(roomId: string, since: number, now: number): number {
    return this.run(
      `UPDATE deliveries SET acked_at = $now
       WHERE acked_at IS NULL AND sent_at IS NULL AND message_id IN (
         SELECT id FROM messages WHERE room_id = $roomId AND from_agent IS NOT NULL AND received_at >= $since)`,
      { roomId, since, now },
    )
  }

  /** Delivery counts for the given messages; messages nobody receives are absent. */
  deliveryCounts(messageIds: readonly string[]): Map<string, DeliveryCounts> {
    const out = new Map<string, DeliveryCounts>()
    if (messageIds.length === 0) return out
    const rows = this.all(
      `SELECT message_id, COUNT(*) AS recipients,
         SUM(CASE WHEN sent_at IS NOT NULL OR acked_at IS NOT NULL THEN 1 ELSE 0 END) AS delivered,
         SUM(CASE WHEN acked_at IS NOT NULL THEN 1 ELSE 0 END) AS acked,
         SUM(CASE WHEN acked_at IS NULL AND stalled_at IS NOT NULL THEN 1 ELSE 0 END) AS stalled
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

  /**
   * Marks deliveries unacknowledged since `cutoff` (counted from the last push to the machine, else from
   * when the message was stored) as stalled, once each, and returns them. Agent messages a pause holds
   * on purpose are left alone.
   */
  markStalledDeliveries(cutoff: number, now: number, paused: boolean, limit = 500): StalledDelivery[] {
    return this.all(
      `UPDATE deliveries SET stalled_at = $now
       WHERE rowid IN (
         SELECT d.rowid FROM deliveries d
           JOIN messages m ON m.id = d.message_id
           LEFT JOIN rooms r ON r.id = m.room_id
         WHERE d.acked_at IS NULL AND d.stalled_at IS NULL AND COALESCE(d.sent_at, d.created_at) <= $cutoff
           AND NOT (m.from_agent IS NOT NULL AND ($paused = 1 OR r.status = 'paused'))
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

  listArtifacts(limit: number): ArtifactMeta[] {
    return this.all(
      `SELECT name, version, mime, size, sha256, by_json, room_id, note, created_at FROM artifacts
       ORDER BY created_at DESC, name, version DESC LIMIT $limit`,
      { limit },
    ).map(toArtifactMeta)
  }

  /** Bytes of stored artifact versions, of one machine's agents or of everyone. */
  artifactBytes(deviceId?: string): number {
    return num(
      this.get(
        `SELECT COALESCE(SUM(size), 0) AS n FROM artifacts
         WHERE $deviceId IS NULL OR json_extract(by_json, '$.deviceId') = $deviceId`,
        { deviceId: deviceId ?? null },
      )?.n,
    )
  }

  /** Keeps the newest `keep` versions of every artifact name. */
  pruneArtifactVersions(keep: number): number {
    return this.run(
      `DELETE FROM artifacts WHERE rowid IN (
         SELECT rowid FROM (SELECT rowid, ROW_NUMBER() OVER (PARTITION BY name ORDER BY version DESC) AS rn
                            FROM artifacts) WHERE rn > $keep)`,
      { keep },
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

  // ---------- approvals ----------

  insertApproval(a: Approval): void {
    this.run(
      `INSERT INTO approvals (id, device_id, agent_id, kind, tool, summary, detail, reasons_json, triggered_by,
         status, created_at, expires_at, decided_at, decided_by)
       VALUES ($id, $deviceId, $agentId, $kind, $tool, $summary, $detail, $reasons, $triggeredBy, $status,
         $createdAt, $expiresAt, NULL, NULL)`,
      {
        id: a.approvalId,
        deviceId: a.deviceId,
        agentId: a.agentId,
        kind: a.kind,
        tool: a.tool,
        summary: a.summary,
        detail: a.detail,
        reasons: JSON.stringify(a.reasons),
        triggeredBy: a.triggeredBy ?? null,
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
      `INSERT INTO operator_sessions (id_hash, created_at, expires_at, last_seen_at)
       VALUES ($idHash, $createdAt, $expiresAt, $lastSeenAt)`,
      { idHash: s.idHash, createdAt: s.createdAt, expiresAt: s.expiresAt, lastSeenAt: s.lastSeenAt },
    )
  }

  getSession(idHash: string): SessionRow | undefined {
    const r = this.get('SELECT * FROM operator_sessions WHERE id_hash = $idHash', { idHash })
    if (!r) return undefined
    return {
      idHash: str(r.id_hash),
      createdAt: num(r.created_at),
      expiresAt: num(r.expires_at),
      lastSeenAt: num(r.last_seen_at),
    }
  }

  touchSession(idHash: string, now: number): void {
    this.run('UPDATE operator_sessions SET last_seen_at = $now WHERE id_hash = $idHash', { idHash, now })
  }

  deleteSession(idHash: string): void {
    this.run('DELETE FROM operator_sessions WHERE id_hash = $idHash', { idHash })
  }

  deleteAllSessions(): void {
    this.run('DELETE FROM operator_sessions')
  }

  pruneSessions(now: number): void {
    this.run('DELETE FROM operator_sessions WHERE expires_at <= $now', { now })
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
