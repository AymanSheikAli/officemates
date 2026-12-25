import { type Envelope, TEAM_ROOM_ID } from '../shared/protocol'

/**
 * Ledger state of one message for one local agent.
 * pending: not shown to the model yet. inflight: taken by a delivery path, waiting for the hand-off to
 * succeed (memory only; a restart turns it back into pending). delivered: shown in full. partial: shown
 * truncated by a hook size cap; the inbox tool still returns it in full. consumed: an `ask` took it as
 * its answer. dropped: never shown (rate limit, identical repeat, queue cap).
 */
export type ItemState = 'pending' | 'inflight' | 'delivered' | 'partial' | 'consumed' | 'dropped'

/** States after which the hub may be told the message was handled. */
export const FINAL_STATES: ReadonlySet<ItemState> = new Set(['delivered', 'partial', 'consumed', 'dropped'])

export interface InboxItem {
  /** Per-agent sequence number; the inbox cursor. */
  seq: number
  envelope: Envelope
  ui: { fromLabel: string; roomTopic?: string; toLabel?: string }
  receivedAt: number
  state: ItemState
  deliveredAt?: number
  /** How it reached the model: UserPromptSubmit, PostToolBatch, PostToolUse, Stop, listen, inbox, ask, resident. */
  via?: string
  dropReason?: 'rate' | 'repeat' | 'overflow'
  /** Sender label resolved when the message arrived (handle, 'operator (hub)', 'officemates (hub)'). */
  fromLabel: string
  fromVendor?: string
  /** Something the reader should know about the sender's machine (e.g. first seen recently). */
  fromNote?: string
  /** On an answer: the question this agent asked. */
  question?: string
}

/** The item shape returned by `resident.wait` and the `inbox` tool, without ledger internals. */
export interface InboxMessage {
  id: string
  seq: number
  type: Envelope['type']
  from: string
  fromVendor?: string
  fromKind: Envelope['from']['kind']
  /** Everyone it went to, when the operator wrote to several agents. */
  to?: string
  meeting?: string
  meetingId?: string
  replyTo?: string
  text: string
  artifact?: Envelope['artifact']
  sentAt: number
  receivedAt: number
}

export function toInboxMessage(item: InboxItem): InboxMessage {
  const env = item.envelope
  const msg: InboxMessage = {
    id: env.id,
    seq: item.seq,
    type: env.type,
    from: item.fromLabel,
    fromKind: env.from.kind,
    text: env.text,
    sentAt: env.ts,
    receivedAt: item.receivedAt,
  }
  if (item.fromVendor) msg.fromVendor = item.fromVendor
  if (item.ui.toLabel) msg.to = item.ui.toLabel
  if (item.ui.roomTopic) msg.meeting = item.ui.roomTopic
  if (env.to.kind === 'room' && env.to.roomId !== TEAM_ROOM_ID) msg.meetingId = env.to.roomId
  if (env.replyTo) msg.replyTo = env.replyTo
  if (env.artifact) msg.artifact = env.artifact
  return msg
}
