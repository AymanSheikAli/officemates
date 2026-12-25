import { TEAM_ROOM_ID } from '../shared/protocol'
import type { DbConnection } from './db-connection'
import { num, type Row, type StoredMessage, toStoredMessage } from './db-rows'

// The chats as pages, newest message first. Every query walks an index backwards from the cursor, so a page
// costs the same however many messages are stored (db-schema.ts has the indexes, history.test.ts the plans).

/** A place in the order all chats use: by arrival, then by row. */
export interface HistoryCursor {
  receivedAt: number
  rowid: number
}

export interface HistoryRow extends StoredMessage, HistoryCursor {}

/** Before anything was ever stored after it: the start of the first page. */
const NEWEST: HistoryCursor = { receivedAt: Number.MAX_SAFE_INTEGER, rowid: Number.MAX_SAFE_INTEGER }

const toHistoryRow = (r: Row): HistoryRow => ({ ...toStoredMessage(r), rowid: num(r.rid) })

const params = (before: HistoryCursor | undefined, limit: number) => {
  const { receivedAt, rowid } = before ?? NEWEST
  return { at: receivedAt, rowid, limit }
}

const olderThanCursor = (m: string) =>
  `${m}.received_at <= $at AND (${m}.received_at < $at OR ${m}.rowid < $rowid)`

export function cursorOf(db: DbConnection, messageId: string): HistoryCursor | undefined {
  const r = db.get('SELECT rowid AS rid, received_at FROM messages WHERE id = $messageId', { messageId })
  return r ? { receivedAt: num(r.received_at), rowid: num(r.rid) } : undefined
}

/** Newest messages of every chat together. */
export function recentPage(db: DbConnection, limit: number): HistoryRow[] {
  return db
    .all('SELECT rowid AS rid, * FROM messages ORDER BY received_at DESC, rowid DESC LIMIT $limit', { limit })
    .map(toHistoryRow)
}

/** One meeting, or the team chat. */
export function roomPage(
  db: DbConnection,
  roomId: string,
  before: HistoryCursor | undefined,
  limit: number,
): HistoryRow[] {
  return db
    .all(
      `SELECT m.rowid AS rid, m.* FROM messages m WHERE m.room_id = $roomId AND ${olderThanCursor('m')}
       ORDER BY m.received_at DESC, m.rowid DESC LIMIT $limit`,
      { roomId, ...params(before, limit) },
    )
    .map(toHistoryRow)
}

/** What the team chat holds between the operator and one agent: messages it was sent, and its own. */
export const AGENT_PAGE_SQL = `
SELECT * FROM (
  SELECT * FROM (
    SELECT m.rowid AS rid, m.* FROM deliveries d CROSS JOIN messages m ON m.id = d.message_id
    WHERE d.agent_id = $agentId AND d.team_at IS NOT NULL
      AND d.team_at <= $at AND (d.team_at < $at OR m.rowid < $rowid)
    ORDER BY d.team_at DESC, m.rowid DESC LIMIT $limit)
  UNION ALL
  SELECT * FROM (
    SELECT m.rowid AS rid, m.* FROM messages m
    WHERE m.from_agent = $agentId AND m.room_id = '${TEAM_ROOM_ID}' AND ${olderThanCursor('m')}
    ORDER BY m.received_at DESC, m.rowid DESC LIMIT $limit))
ORDER BY received_at DESC, rid DESC LIMIT $limit`

export function agentPage(
  db: DbConnection,
  agentId: string,
  before: HistoryCursor | undefined,
  limit: number,
): HistoryRow[] {
  return db.all(AGENT_PAGE_SQL, { agentId, ...params(before, limit) }).map(toHistoryRow)
}

/**
 * What agents say to each other outside meetings: the newest few of each pair, merged. Reading the pairs one
 * by one stays fast when the office is full of other messages, and there are few pairs next to messages.
 */
export const TALK_PAGE_SQL = `
SELECT m.rowid AS rid, m.* FROM messages m JOIN (
  SELECT p.rowid AS id FROM rooms r CROSS JOIN messages p ON p.rowid IN (
    SELECT x.rowid FROM messages x WHERE x.room_id = r.id AND ${olderThanCursor('x')}
    ORDER BY x.received_at DESC, x.rowid DESC LIMIT $limit)
  WHERE r.kind = 'dm' AND r.id != '${TEAM_ROOM_ID}'
  ORDER BY p.received_at DESC, p.rowid DESC LIMIT $limit) page ON page.id = m.rowid
ORDER BY m.received_at DESC, m.rowid DESC`

export function talkPage(db: DbConnection, before: HistoryCursor | undefined, limit: number): HistoryRow[] {
  return db.all(TALK_PAGE_SQL, params(before, limit)).map(toHistoryRow)
}
