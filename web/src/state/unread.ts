// What the person has not seen yet. A mark is the id of the newest message read in a chat. The team chat
// and the chat with one agent show the same messages, so reading one of them counts for both. Pure.

import type { UiMessage } from '../../../src/shared/protocol'
import { belongsTo, type ChatView, chatKey, isTalk, isTeamMessage } from '../chat/views'

/** Chat key -> id of the newest message read there. */
export type ReadMarks = Readonly<Record<string, string>>

export interface Unread {
  /** Messages from agents to the person. */
  team: number
  byAgent: ReadonlyMap<string, number>
  /** Agent talk has something new. */
  talk: boolean
  /** Meetings with something new. */
  meetings: ReadonlySet<string>
}

const agentKey = (id: string): string => chatKey({ kind: 'agent', id })

export function countUnread(messages: readonly UiMessage[], marks: ReadMarks): Unread {
  const at = new Map(messages.map((m, i) => [m.id, i]))
  // A mark that is no longer in the list is older than everything in it.
  const readTo = (key: string): number => at.get(marks[key] ?? '') ?? -1
  const team = readTo('team')
  const talk = readTo('talk')
  const byAgent = new Map<string, number>()
  const meetings = new Set<string>()
  let total = 0
  let newTalk = false
  for (const [i, m] of messages.entries()) {
    if (m.from.kind === 'operator') continue
    if (isTeamMessage(m)) {
      if (m.from.kind !== 'agent' || i <= team || i <= readTo(agentKey(m.from.agentId))) continue
      total++
      byAgent.set(m.from.agentId, (byAgent.get(m.from.agentId) ?? 0) + 1)
    } else if (isTalk(m)) newTalk ||= i > talk
    else if (m.to.kind === 'room' && i > readTo(chatKey({ kind: 'meeting', id: m.to.roomId })))
      meetings.add(m.to.roomId)
  }
  return { team: total, byAgent, talk: newTalk, meetings }
}

/** The oldest message of a chat that was not read yet, for the line that says "New". */
export function firstUnread(
  messages: readonly UiMessage[],
  marks: ReadMarks,
  view: ChatView,
): string | undefined {
  const at = new Map(messages.map((m, i) => [m.id, i]))
  const readTo = (key: string): number => at.get(marks[key] ?? '') ?? -1
  const own = readTo(chatKey(view))
  const team = view.kind === 'agent' ? readTo('team') : -1
  for (const [i, m] of messages.entries()) {
    if (m.from.kind === 'operator' || !belongsTo(m, view) || i <= own || i <= team) continue
    if (view.kind === 'team' && m.from.kind === 'agent' && i <= readTo(agentKey(m.from.agentId))) continue
    return m.id
  }
  return undefined
}

/** Marks a chat as read up to its newest message. Returns the same object when nothing changes. */
export function markRead(messages: readonly UiMessage[], marks: ReadMarks, view: ChatView): ReadMarks {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as UiMessage
    if (!belongsTo(m, view)) continue
    const key = chatKey(view)
    return marks[key] === m.id ? marks : { ...marks, [key]: m.id }
  }
  return marks
}

/** For a browser that opens this office for the first time: what is there already is not news. */
export function markAllRead(messages: readonly UiMessage[]): ReadMarks {
  let marks: ReadMarks = {}
  for (const m of messages) {
    if (isTeamMessage(m)) marks = { ...marks, team: m.id }
    else if (isTalk(m)) marks = { ...marks, talk: m.id }
    else if (m.to.kind === 'room') marks = { ...marks, [chatKey({ kind: 'meeting', id: m.to.roomId })]: m.id }
  }
  return marks
}
