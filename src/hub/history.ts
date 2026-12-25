import { z } from 'zod'
import { OfficematesError } from '../shared/errors'
import {
  AgentIdSchema,
  HISTORY_VIEWS,
  type HistoryPage,
  MessageIdSchema,
  RoomIdSchema,
  TEAM_ROOM_ID,
  type UiMessage,
} from '../shared/protocol'
import type { HubCore } from './core'
import type { RoomRow, StoredMessage } from './db'
import {
  agentPage,
  cursorOf,
  type HistoryCursor,
  type HistoryRow,
  recentPage,
  roomPage,
  talkPage,
} from './db-history'
import { uiMessage } from './views'

const SNAPSHOT_MESSAGES = 200
/** The team chat is what the office opens with: talk between agents must not push it out of the snapshot. */
const SNAPSHOT_TEAM_MESSAGES = 100

const PAGE_DEFAULT = 50
const PAGE_MAX = 100

/** What `GET /api/messages` takes. `before`: only messages older than that one. */
const PageSchema = {
  before: MessageIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
}
const HistoryQuerySchema = z.discriminatedUnion('view', [
  z.object({ view: z.literal('team'), ...PageSchema }),
  z.object({ view: z.literal('talk'), ...PageSchema }),
  z.object({ view: z.literal('agent'), id: AgentIdSchema, ...PageSchema }),
  z.object({ view: z.literal('meeting'), id: RoomIdSchema, ...PageSchema }),
])
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>

export function parseHistoryQuery(params: URLSearchParams): HistoryQuery {
  const parsed = HistoryQuerySchema.safeParse(Object.fromEntries(params))
  if (parsed.success) return parsed.data
  const field = parsed.error.issues[0]?.path[0]
  const want: Record<string, string> = {
    view: `view must be one of ${HISTORY_VIEWS.join(', ')}`,
    id: 'id must name the agent or the meeting',
    before: 'before must be a message id',
    limit: `limit must be a number from 1 to ${PAGE_MAX}`,
  }
  throw new OfficematesError('bad_request', want[String(field)] ?? 'invalid request')
}

/** Stored messages as the browser shows them. */
export class History {
  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  page(q: HistoryQuery): HistoryPage {
    const cursor = q.before === undefined ? undefined : cursorOf(this.db, q.before)
    // Unknown means it was deleted for its age, and everything before it with it.
    if (q.before !== undefined && !cursor) return { messages: [], more: false }
    // One more than asked for tells whether there is another page.
    const rows = this.rows(q, cursor, q.limit + 1)
    return {
      messages: this.view(rows.slice(0, q.limit).reverse()),
      more: rows.length > q.limit,
    }
  }

  private rows(q: HistoryQuery, before: HistoryCursor | undefined, limit: number): HistoryRow[] {
    switch (q.view) {
      case 'team':
        return roomPage(this.db, TEAM_ROOM_ID, before, limit)
      case 'talk':
        return talkPage(this.db, before, limit)
      case 'agent':
        return agentPage(this.db, q.id, before, limit)
      case 'meeting':
        if (this.db.getRoom(q.id)?.kind !== 'meeting') {
          throw new OfficematesError('not_found', 'unknown meeting')
        }
        return roomPage(this.db, q.id, before, limit)
    }
  }

  /** What a browser starts with: the newest messages overall and those of the team chat, oldest first. */
  recent(): UiMessage[] {
    const byRow = new Map<number, HistoryRow>()
    for (const m of recentPage(this.db, SNAPSHOT_MESSAGES)) byRow.set(m.rowid, m)
    for (const m of roomPage(this.db, TEAM_ROOM_ID, undefined, SNAPSHOT_TEAM_MESSAGES)) byRow.set(m.rowid, m)
    const rows = [...byRow.values()].sort((a, b) => a.receivedAt - b.receivedAt || a.rowid - b.rowid)
    return this.view(rows)
  }

  private view(messages: readonly StoredMessage[]): UiMessage[] {
    const handles = this.core.handleLookup()
    const progress = this.core.delivery.progressOf(messages.map((m) => m.envelope.id))
    const rooms = new Map<string, RoomRow | undefined>()
    const roomOf = (id: string | null) => {
      if (id === null) return undefined
      if (!rooms.has(id)) rooms.set(id, this.db.getRoom(id))
      return rooms.get(id)
    }
    return messages.map((m) => uiMessage(m, roomOf(m.roomId), handles, progress.get(m.envelope.id)))
  }
}
