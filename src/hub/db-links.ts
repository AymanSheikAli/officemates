import type { DbConnection } from './db-connection'
import { num, optNum, optStr, type Row, type StoredMessage, str, toStoredMessage } from './db-rows'

// Apps connected to /mcp ("links") and their mail. A linked app has no daemon that keeps an inbox for it, so
// its unread messages are the open deliveries here.

export interface LinkRow {
  id: string
  agentId: string
  /** The agent's name. */
  name: string
  peerTalk: boolean
  createdAt: number
  lastUsedAt: number | null
  client: string | null
}

const SELECT_LINK = 'SELECT l.*, a.name FROM links l JOIN agents a ON a.id = l.agent_id'

const toLink = (r: Row): LinkRow => ({
  id: str(r.id),
  agentId: str(r.agent_id),
  name: str(r.name),
  peerTalk: num(r.peer_talk) === 1,
  createdAt: num(r.created_at),
  lastUsedAt: optNum(r.last_used_at),
  client: optStr(r.client),
})

const linkWhere = (db: DbConnection, where: string, value: string): LinkRow | undefined => {
  const r = db.get(`${SELECT_LINK} WHERE ${where} = $value`, { value })
  return r ? toLink(r) : undefined
}

export const getLink = (db: DbConnection, id: string) => linkWhere(db, 'l.id', id)
export const linkOfAgent = (db: DbConnection, agentId: string) => linkWhere(db, 'l.agent_id', agentId)
export const linkOfToken = (db: DbConnection, tokenHash: string) => linkWhere(db, 'l.token_hash', tokenHash)

export function listLinks(db: DbConnection): LinkRow[] {
  return db.all(`${SELECT_LINK} ORDER BY l.created_at, l.rowid`).map(toLink)
}

export function insertLink(
  db: DbConnection,
  l: { id: string; agentId: string; tokenHash: string; peerTalk: boolean; createdAt: number },
): void {
  db.run(
    `INSERT INTO links (id, agent_id, token_hash, peer_talk, created_at)
     VALUES ($id, $agentId, $tokenHash, $peerTalk, $createdAt)`,
    { ...l, peerTalk: l.peerTalk ? 1 : 0 },
  )
}

export function setLinkPeerTalk(db: DbConnection, id: string, on: boolean): void {
  db.run('UPDATE links SET peer_talk = $on WHERE id = $id', { id, on: on ? 1 : 0 })
}

export function touchLink(db: DbConnection, id: string, now: number, client: string | null): void {
  db.run('UPDATE links SET last_used_at = $now, client = $client WHERE id = $id', { id, now, client })
}

export function deleteLink(db: DbConnection, id: string): void {
  db.run('DELETE FROM links WHERE id = $id', { id })
}

export interface Mail extends StoredMessage {
  /** Topic of the meeting it was written in. */
  meetingTopic: string | null
  /** It was in an earlier answer that may not have reached the app. */
  repeat: boolean
}

export const UNREAD_MAIL_SQL = `
SELECT m.*, CASE r.kind WHEN 'meeting' THEN r.topic END AS meeting_topic, d.handed_at
FROM deliveries d JOIN messages m ON m.id = d.message_id LEFT JOIN rooms r ON r.id = m.room_id
WHERE d.agent_id = $agentId AND d.acked_at IS NULL AND d.sent_at IS NOT NULL
  AND ($answerTo IS NULL OR (m.type = 'answer' AND m.reply_to = $answerTo))
ORDER BY m.received_at, m.rowid LIMIT $limit`

/**
 * Messages for an agent that nothing holds back and that it has not read, oldest first. With `answerTo`:
 * answers to that question only.
 */
export function unreadMail(db: DbConnection, agentId: string, limit: number, answerTo?: string): Mail[] {
  return db.all(UNREAD_MAIL_SQL, { agentId, limit, answerTo: answerTo ?? null }).map((r) => ({
    ...toStoredMessage(r),
    meetingTopic: optStr(r.meeting_topic),
    repeat: optNum(r.handed_at) !== null,
  }))
}

/** The messages went out in an answer. Whether the app got it shows later. */
export function markHanded(
  db: DbConnection,
  agentId: string,
  messageIds: readonly string[],
  now: number,
): void {
  db.run(
    `UPDATE deliveries SET handed_at = $now WHERE agent_id = $agentId AND acked_at IS NULL
       AND message_id IN (SELECT value FROM json_each($ids))`,
    { agentId, now, ids: JSON.stringify(messageIds) },
  )
}

export function markRead(
  db: DbConnection,
  agentId: string,
  messageIds: readonly string[],
  now: number,
): void {
  db.run(
    `UPDATE deliveries SET acked_at = $now WHERE agent_id = $agentId AND acked_at IS NULL
       AND message_id IN (SELECT value FROM json_each($ids))`,
    { agentId, now, ids: JSON.stringify(messageIds) },
  )
}
