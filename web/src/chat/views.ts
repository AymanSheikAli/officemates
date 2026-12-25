// The chats the sidebar offers, and which messages belong to each. Pure.

import { type HistoryView, TEAM_ROOM_ID, type UiMessage } from '../../../src/shared/protocol'

export type ChatView =
  | { kind: 'team' }
  | { kind: 'agent'; id: string }
  | { kind: 'talk' }
  | { kind: 'meeting'; id: string }

export function chatKey(v: ChatView): string {
  return v.kind === 'agent' || v.kind === 'meeting' ? `${v.kind}:${v.id}` : v.kind
}

/** The query the hub's history endpoint answers for this chat. */
export function historyQuery(v: ChatView): { view: HistoryView; id?: string } {
  return v.kind === 'agent' || v.kind === 'meeting' ? { view: v.kind, id: v.id } : { view: v.kind }
}

/** Between the person and the agents. Direct messages to one agent are from hubs that ran 0.1. */
export function isTeamMessage(m: UiMessage): boolean {
  if (m.to.kind === 'room') return m.to.roomId === TEAM_ROOM_ID
  return m.from.kind === 'operator'
}

/** What agents tell each other outside meetings, with the hub's notices about it. */
export function isTalk(m: UiMessage): boolean {
  if (m.to.kind !== 'agent') return false
  return m.from.kind === 'agent' || (m.from.kind === 'system' && m.roomTopic === undefined)
}

/** The agents a message from the person went to. */
export function recipientIds(m: UiMessage): string[] {
  if (m.recipients) return m.recipients.map((r) => r.agentId)
  return m.to.kind === 'agent' ? [m.to.agentId] : []
}

export function belongsTo(m: UiMessage, v: ChatView): boolean {
  switch (v.kind) {
    case 'team':
      return isTeamMessage(m)
    case 'agent':
      if (!isTeamMessage(m)) return false
      return m.from.kind === 'agent' ? m.from.agentId === v.id : recipientIds(m).includes(v.id)
    case 'talk':
      return isTalk(m)
    case 'meeting':
      // Invitations go to one agent each and are not part of what is said in the room.
      return m.to.kind === 'room' && m.to.roomId === v.id
  }
}

/** Pages loaded from the hub, followed by what the live socket has, without the overlap. */
export function messagesOf(
  older: readonly UiMessage[],
  live: readonly UiMessage[],
  v: ChatView,
): UiMessage[] {
  const recent = live.filter((m) => belongsTo(m, v))
  if (older.length === 0) return recent
  const ids = new Set(recent.map((m) => m.id))
  return [...older.filter((m) => !ids.has(m.id) && belongsTo(m, v)), ...recent]
}
