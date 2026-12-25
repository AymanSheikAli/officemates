// Turns messages into the rows a chat shows: days, groups, quotes, and in the team chat one quiet line for
// what the agents did in between. Pure.

import type { AgentInfo, Approval, Meeting, UiMessage } from '../../../src/shared/protocol'
import { belongsTo, type ChatView, isTalk, recipientIds } from './views'

export type Row =
  | { kind: 'day'; key: string; ts: number }
  | { kind: 'new'; key: string }
  | {
      kind: 'message'
      key: string
      m: UiMessage
      /** Starts a group: shows who and when. */
      head: boolean
      /** The message it answers, when that is not clear from the messages above. */
      quote: UiMessage | null
    }
  | { kind: 'notice'; key: string; m: UiMessage }
  | { kind: 'talk'; key: string; ts: number; agents: readonly string[]; count: number }
  | { kind: 'approval'; key: string; ts: number; approval: Approval }
  | { kind: 'meeting'; key: string; ts: number; meeting: Meeting; what: 'started' | 'ended' }

export interface StreamInput {
  view: ChatView
  /** Pages loaded from the hub, all before `live`. */
  older: readonly UiMessage[]
  /** Everything the live socket has, of every chat. */
  live: readonly UiMessage[]
  approvals: Iterable<Approval>
  meetings: Iterable<Meeting>
  /** Id of the first message not read when the chat was opened. */
  firstUnread?: string | undefined
  /** Nothing older exists, so events from before the first message belong here too. */
  complete: boolean
}

/** Messages of one sender this close together share a head. */
const GROUP_MS = 5 * 60_000

type Event =
  | { ts: number; row: Extract<Row, { kind: 'approval' }> }
  | { ts: number; row: Extract<Row, { kind: 'meeting' }> }

export function buildStream(input: StreamInput): Row[] {
  const { view } = input
  const rows = new Rows(input.firstUnread)
  const events = eventsFor(input)
  const byId = new Map<string, UiMessage>()
  let next = 0
  /** Sender clocks differ a little; the stream's own clock never runs backwards. */
  let clock = Number.NEGATIVE_INFINITY
  let started = input.complete
  const eventsUntil = (ts: number) => {
    for (; next < events.length && (events[next] as Event).ts <= ts; next++)
      if (started) rows.event(events[next] as Event)
  }
  const add = (m: UiMessage) => {
    clock = Math.max(clock, m.ts)
    eventsUntil(clock)
    started = true
    byId.set(m.id, m)
    rows.message(m, clock, m.replyTo ? byId.get(m.replyTo) : undefined)
  }
  const liveIds = new Set(input.live.map((m) => m.id))
  for (const m of input.older) if (!liveIds.has(m.id) && belongsTo(m, view)) add(m)
  for (const m of input.live) {
    if (belongsTo(m, view)) add(m)
    else if (view.kind === 'team' && isTalk(m) && started) {
      clock = Math.max(clock, m.ts)
      eventsUntil(clock)
      rows.talk(m, clock)
    }
  }
  eventsUntil(Number.POSITIVE_INFINITY)
  return rows.list
}

class Rows {
  readonly list: Row[] = []
  private day = ''

  constructor(private readonly firstUnread: string | undefined) {}

  private startDay(ts: number): void {
    const day = new Date(ts).toDateString()
    if (day === this.day) return
    this.day = day
    this.list.push({ kind: 'day', key: `day:${day}`, ts })
  }

  event(e: Event): void {
    this.startDay(e.ts)
    this.list.push(e.row)
  }

  message(m: UiMessage, ts: number, repliesTo: UiMessage | undefined): void {
    this.startDay(ts)
    if (m.id === this.firstUnread) this.list.push({ kind: 'new', key: 'new' })
    if (m.from.kind === 'system') {
      this.list.push({ kind: 'notice', key: m.id, m })
      return
    }
    const last = this.list[this.list.length - 1]
    const above = last?.kind === 'message' ? last.m : undefined
    const quote = repliesTo && !this.isObvious(repliesTo) ? repliesTo : null
    const head =
      !above || quote !== null || m.type === 'ask' || !sameParties(above, m) || ts - above.ts > GROUP_MS
    this.list.push({ kind: 'message', key: m.id, m, head, quote })
  }

  talk(m: UiMessage, ts: number): void {
    if (m.from.kind !== 'agent' || m.to.kind !== 'agent') return
    const last = this.list[this.list.length - 1]
    const pair = [m.from.agentId, m.to.agentId]
    if (last?.kind === 'talk') {
      const agents = [...new Set([...last.agents, ...pair])]
      this.list[this.list.length - 1] = { ...last, ts, agents, count: last.count + 1 }
      return
    }
    this.startDay(ts)
    this.list.push({ kind: 'talk', key: `talk:${m.id}`, ts, agents: pair, count: 1 })
  }

  /**
   * An answer to the last thing the person wrote needs no quote, however many agents answer it. An answer to
   * an agent needs none only right below.
   */
  private isObvious(repliesTo: UiMessage): boolean {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const row = this.list[i] as Row
      if (row.kind !== 'message') continue
      if (repliesTo.from.kind !== 'operator') return row.m.id === repliesTo.id
      if (row.m.from.kind === 'operator') return row.m.id === repliesTo.id
    }
    return false
  }
}

function sameParties(a: UiMessage, b: UiMessage): boolean {
  if (a.from.kind !== b.from.kind) return false
  if (a.from.kind === 'agent' && b.from.kind === 'agent' && a.from.agentId !== b.from.agentId) return false
  const target = (m: UiMessage) => {
    if (m.recipients) return recipientIds(m).join()
    return m.to.kind === 'room' ? m.to.roomId : m.to.agentId
  }
  return target(a) === target(b)
}

function eventsFor(input: StreamInput): Event[] {
  const { view } = input
  const out: Event[] = []
  if (view.kind === 'team' || view.kind === 'agent')
    for (const approval of input.approvals) {
      if (approval.status === 'pending' || approval.decidedAt === undefined) continue
      if (view.kind === 'agent' && approval.agentId !== view.id) continue
      const ts = approval.decidedAt
      out.push({ ts, row: { kind: 'approval', key: `approval:${approval.approvalId}`, ts, approval } })
    }
  if (view.kind === 'team')
    for (const meeting of input.meetings) {
      const id = meeting.meetingId
      const push = (what: 'started' | 'ended', ts: number) =>
        out.push({ ts, row: { kind: 'meeting', key: `${what}:${id}`, ts, meeting, what } })
      push('started', meeting.createdAt)
      if (meeting.status === 'ended' && meeting.endedAt !== undefined) push('ended', meeting.endedAt)
    }
  return out.sort((a, b) => a.ts - b.ts)
}

/** Questions agents asked the person that nobody answered yet, oldest first. */
export function openQuestions(
  messages: readonly UiMessage[],
  agents: ReadonlyMap<string, AgentInfo>,
  now: number,
): UiMessage[] {
  const answered = new Set<string>()
  const wroteAfter = new Set<string>()
  const open: UiMessage[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as UiMessage
    if (m.from.kind === 'operator') {
      if (m.replyTo) answered.add(m.replyTo)
      for (const id of recipientIds(m)) wroteAfter.add(id)
      continue
    }
    if (m.type !== 'ask' || m.from.kind !== 'agent' || m.to.kind !== 'room') continue
    const id = m.from.agentId
    // Whoever wrote to the agent afterwards has seen the question.
    if (answered.has(m.id) || wroteAfter.has(id) || !agents.has(id)) continue
    if (now - m.ts > QUESTION_MS) break
    open.push(m)
  }
  return open.reverse()
}

/** A question older than a day is history. */
const QUESTION_MS = 24 * 60 * 60_000
