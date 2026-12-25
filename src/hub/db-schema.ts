import { OfficematesError } from '../shared/errors'
import { TEAM_ROOM_ID } from '../shared/protocol'
import type { DbConnection } from './db-connection'
import { str } from './db-rows'
import { TEAM_DM_KEY } from './team'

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

/**
 * Creates or updates the schema. Every step adds tables, indexes or nullable columns only and may run again
 * at any time: an older hub still opens the database (so the schema version stays), and a CLI command may
 * run this while the hub is up.
 */
export function migrate(db: DbConnection): void {
  db.exec(SCHEMA)
  addColumn(db, 'deliveries', 'stalled_at', 'INTEGER')
  // Settled without being read (db-give-up.ts).
  addColumn(db, 'deliveries', 'given_up_at', 'INTEGER')
  // Was in an answer to a linked app, which has not shown yet that it got it (link-session.ts).
  addColumn(db, 'deliveries', 'handed_at', 'INTEGER')
  db.exec(
    `CREATE INDEX IF NOT EXISTS deliveries_waiting ON deliveries (created_at)
     WHERE acked_at IS NULL AND stalled_at IS NULL`,
  )
  db.exec('CREATE INDEX IF NOT EXISTS deliveries_agent_open ON deliveries (agent_id) WHERE acked_at IS NULL')
  migrateHubCore(db)
  migrateOperatorAccess(db)
  migrateTeamChat(db)
  // Names the operator replaced since the agent's machine last registered it (JSON list).
  addColumn(db, 'agents', 'renamed_from_json', 'TEXT')
  // Apps connected to /mcp with a token. A link's name and vendor are those of its agent.
  db.exec(`CREATE TABLE IF NOT EXISTS links (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,
    peer_talk INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    client TEXT
  ) STRICT`)
  checkSchemaVersion(db)
}

function checkSchemaVersion(db: DbConnection): void {
  const current = getMeta(db, 'schema_version')
  if (current === undefined) setMeta(db, 'schema_version', String(SCHEMA_VERSION))
  else if (Number(current) > SCHEMA_VERSION) {
    throw new OfficematesError(
      'conflict',
      `hub database schema v${current} is newer than this build supports`,
    )
  }
}

/**
 * Operator sign-in uses one-time links instead of one reusable admin token. Adds the link table and the
 * session columns the office lists, gives invites an id the office can name, and retires the old token
 * with every session it created. Additive and idempotent: a CLI process may run it while the hub runs.
 */
function migrateOperatorAccess(db: DbConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS login_links (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    used_at INTEGER,
    used_by TEXT
  ) STRICT`)
  addColumn(db, 'operator_sessions', 'sid', 'TEXT')
  addColumn(db, 'operator_sessions', 'address', 'TEXT')
  addColumn(db, 'operator_sessions', 'user_agent', 'TEXT')
  addColumn(db, 'invites', 'id', 'TEXT')
  db.tx(() => {
    // Sessions without a public id came from the reusable admin token.
    db.run('DELETE FROM operator_sessions WHERE sid IS NULL')
    db.run(`DELETE FROM meta WHERE key = 'admin_token_hash'`)
    db.run('UPDATE invites SET id = lower(hex(randomblob(8))) WHERE id IS NULL')
  })
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS operator_sessions_sid ON operator_sessions (sid)')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS invites_id ON invites (id)')
}

/** Adds a nullable column unless it is there (another process may add it at the same moment). */
function addColumn(db: DbConnection, table: string, column: string, type: string): void {
  const has = () => db.all(`PRAGMA table_info(${table})`).some((r) => str(r.name) === column)
  if (has()) return
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  } catch (e) {
    // Another process on the same data dir may have added it a moment ago.
    if (!has()) throw e
  }
}

/**
 * Hub core hardening: forgotten agent ids, artifact name owners, what machines report about themselves.
 * New tables and nullable columns only, so an older hub still opens the database.
 */
function migrateHubCore(db: DbConnection): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS agent_tombstones (
  agent_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  removed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS artifact_owners (
  name TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  others_may_add INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS messages_artifact_ref
  ON messages (json_extract(artifact_json, '$.name'), json_extract(artifact_json, '$.version'))
  WHERE artifact_json IS NOT NULL;
`)
  addColumn(db, 'artifact_owners', 'agent_id', 'TEXT')
  // The tool input field by field, and whether that is all of it.
  addColumn(db, 'approvals', 'fields_json', 'TEXT')
  addColumn(db, 'approvals', 'complete', 'INTEGER')
  addColumn(db, 'approvals', 'input_sha256', 'TEXT')
  addColumn(db, 'approvals', 'triggered_by_label', 'TEXT')
  addColumn(db, 'approvals', 'in_window', 'INTEGER')
  addColumn(db, 'devices', 'local_policy_json', 'TEXT')
  addColumn(db, 'devices', 'last_address', 'TEXT')
  addColumn(db, 'devices', 'last_address_at', 'INTEGER')
  if (getMeta(db, 'artifact_owners_backfilled') === undefined) {
    // Names shared before owners were recorded belong to the machine that shared their oldest version.
    db.exec(
      `INSERT OR IGNORE INTO artifact_owners (name, device_id, created_at, others_may_add)
       SELECT a.name, json_extract(a.by_json, '$.deviceId'), a.created_at, 0 FROM artifacts a
       WHERE json_extract(a.by_json, '$.kind') = 'agent'
         AND a.version = (SELECT MIN(b.version) FROM artifacts b WHERE b.name = a.name)`,
    )
    setMeta(db, 'artifact_owners_backfilled', '1')
  }
}

/**
 * The team chat. Creates its room, and moves the operator's direct messages of 0.1 (one room per agent) into
 * it: one place holds everything the operator and the agents said to each other.
 */
function migrateTeamChat(db: DbConnection): void {
  addColumn(db, 'deliveries', 'team_at', 'INTEGER')
  // One agent's part of the team chat: what it was sent, and what it wrote.
  db.exec(
    'CREATE INDEX IF NOT EXISTS deliveries_team ON deliveries (agent_id, team_at) WHERE team_at IS NOT NULL',
  )
  db.exec(
    `CREATE INDEX IF NOT EXISTS messages_team_from ON messages (from_agent, received_at)
     WHERE room_id = '${TEAM_ROOM_ID}'`,
  )
  db.run(
    `INSERT OR IGNORE INTO rooms (id, kind, dm_key, created_by_json, created_at, status, max_turns, deadline,
       last_message_at)
     VALUES ($id, 'dm', $key, '{"kind":"system"}', $now, 'active', 0, 0, $now)`,
    { id: TEAM_ROOM_ID, key: TEAM_DM_KEY, now: Date.now() },
  )
  const operatorRooms = `SELECT id FROM rooms WHERE kind = 'dm' AND dm_key LIKE 'agent:%|operator:%'`
  if (!db.get(`${operatorRooms} LIMIT 1`)) return
  db.tx(() => {
    db.run(
      `UPDATE deliveries SET team_at = created_at
       WHERE message_id IN (SELECT id FROM messages WHERE room_id IN (${operatorRooms}))`,
    )
    db.run(`UPDATE messages SET room_id = $team WHERE room_id IN (${operatorRooms})`, { team: TEAM_ROOM_ID })
    db.run(`DELETE FROM room_members WHERE room_id IN (${operatorRooms})`)
    db.run(`DELETE FROM rooms WHERE id IN (${operatorRooms})`)
  })
}

export function getMeta(db: DbConnection, key: string): string | undefined {
  const r = db.get('SELECT value FROM meta WHERE key = $key', { key })
  return r ? str(r.value) : undefined
}

export function setMeta(db: DbConnection, key: string, value: string): void {
  db.run(
    'INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    { key, value },
  )
}
