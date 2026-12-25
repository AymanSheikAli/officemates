import type { SQLInputValue } from 'node:sqlite'
import { TEAM_ROOM_ID } from '../shared/protocol'
import type { DbConnection } from './db-connection'
import { str } from './db-rows'

// Messages an agent will never be handed: its queue is full or was cleared, it left the office, or it may not
// see them any more. They are settled (`acked_at`), so nothing waits for them, and marked (`given_up_at`), so
// that nobody takes them for read.

/** Gives up the open deliveries that match `where`; returns the message ids, each once. */
function giveUp(
  db: DbConnection,
  where: string,
  now: number,
  params: Record<string, SQLInputValue>,
): string[] {
  const rows = db.all(
    `UPDATE deliveries SET acked_at = $now, given_up_at = $now WHERE acked_at IS NULL AND ${where}
     RETURNING message_id`,
    { ...params, now },
  )
  return [...new Set(rows.map((r) => str(r.message_id)))]
}

/** Everything the agent has not read. */
export function giveUpMail(db: DbConnection, agentId: string, now: number): string[] {
  return giveUp(db, 'agent_id = $agentId', now, { agentId })
}

/** What was given up for an agent, newest first. */
export function givenUpMail(db: DbConnection, agentId: string, limit: number): string[] {
  return db
    .all(
      `SELECT message_id FROM deliveries WHERE agent_id = $agentId AND given_up_at IS NOT NULL
       ORDER BY created_at DESC LIMIT $limit`,
      { agentId, limit },
    )
    .map((r) => str(r.message_id))
}

/** The agent's `count` oldest waiting messages. */
export function giveUpOldestMail(db: DbConnection, agentId: string, count: number, now: number): string[] {
  return giveUp(
    db,
    `rowid IN (SELECT rowid FROM deliveries WHERE agent_id = $agentId AND acked_at IS NULL
               ORDER BY created_at, rowid LIMIT $count)`,
    now,
    { agentId, count },
  )
}

/** Unread messages that other agents wrote or that belong to a meeting; the operator's stay. */
export function giveUpPeerMail(db: DbConnection, agentId: string, now: number): string[] {
  return giveUp(
    db,
    `agent_id = $agentId AND message_id IN (
       SELECT m.id FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.agent_id = $agentId AND d.acked_at IS NULL AND m.room_id IS NOT '${TEAM_ROOM_ID}'
         AND json_extract(m.from_json, '$.kind') != 'operator')`,
    now,
    { agentId },
  )
}

/** Everything still queued for a machine. */
export function giveUpDeviceQueue(db: DbConnection, deviceId: string, now: number): string[] {
  return giveUp(db, 'device_id = $deviceId', now, { deviceId })
}

/** Agent messages a paused room has held since it paused (the room is closing). */
export function giveUpHeld(db: DbConnection, roomId: string, since: number, now: number): string[] {
  return giveUp(
    db,
    `sent_at IS NULL AND message_id IN (
       SELECT id FROM messages WHERE room_id = $roomId AND from_agent IS NOT NULL AND received_at >= $since)`,
    now,
    { roomId, since },
  )
}
