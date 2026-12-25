// Applies the hub's snapshot and update frames to an immutable office state. Pure and DOM-free: the store,
// the fixture feed and the unit tests all go through applyFrame.

import type {
  AgentInfo,
  Approval,
  ArtifactMeta,
  HistoryPage,
  HubInfo,
  HubToUiFrame,
  LinkInfo,
  MachineInfo,
  Meeting,
  PolicyBundle,
  Stats,
  UiMessage,
} from '../../../src/shared/protocol'
import { belongsTo, type ChatView, chatKey, messagesOf } from '../chat/views'

export const MESSAGES_MAX = 1000
export const ARTIFACTS_MAX = 300
export const APPROVALS_MAX = 300
export const MEETINGS_MAX = 120
export const TOASTS_MAX = 4
/** A snapshot ends with the newest messages of the whole office, this many when there are more. */
export const SNAPSHOT_NEWEST = 200
/** Older pages kept for one chat. Beyond it they are dropped, and load again when someone scrolls there. */
export const OLDER_MAX = 2000

export type ToastLevel = 'info' | 'warn' | 'error'

export interface Toast {
  id: number
  level: ToastLevel
  text: string
  /** Wall-clock ms when it was shown. */
  at: number
}

/** History of one chat from before the messages the live socket has, oldest first and without a gap. */
export interface OlderPages {
  view: ChatView
  messages: readonly UiMessage[]
  /** The hub has more before these. */
  more: boolean
}

export interface OfficeState {
  /** A snapshot has been applied since the last reset. */
  ready: boolean
  hub: HubInfo | null
  demo: boolean
  machines: ReadonlyMap<string, MachineInfo>
  agents: ReadonlyMap<string, AgentInfo>
  meetings: ReadonlyMap<string, Meeting>
  approvals: ReadonlyMap<string, Approval>
  /** In the order the hub received them, each id once. */
  messages: readonly UiMessage[]
  messageIds: ReadonlySet<string>
  /** By chat key; only chats where someone scrolled up. */
  older: ReadonlyMap<string, OlderPages>
  /** `messages` holds everything the hub has. */
  complete: boolean
  /** Oldest first. */
  artifacts: readonly ArtifactMeta[]
  /** Apps connected straight to the hub. */
  links: readonly LinkInfo[]
  policy: PolicyBundle | null
  stats: Stats | null
  toasts: readonly Toast[]
  /** Incremented on every change. */
  rev: number
  /** Incremented per snapshot (a reconnect resyncs everything). */
  epoch: number
}

export function initialState(): OfficeState {
  return {
    ready: false,
    hub: null,
    demo: false,
    machines: new Map(),
    agents: new Map(),
    meetings: new Map(),
    approvals: new Map(),
    messages: [],
    messageIds: new Set(),
    older: new Map(),
    complete: false,
    artifacts: [],
    links: [],
    policy: null,
    stats: null,
    toasts: [],
    rev: 0,
    epoch: 0,
  }
}

let toastSeq = 0

const artifactKey = (a: ArtifactMeta): string => `${a.name}@${a.version}`

function withMap<V>(m: ReadonlyMap<string, V>, key: string, value: V): Map<string, V> {
  const next = new Map(m)
  next.set(key, value)
  return next
}

type MessageFields = Pick<OfficeState, 'messages' | 'messageIds' | 'older' | 'complete'>

/**
 * Keeps the newest messages. What falls out moves to the older pages of the chats that have some, so a
 * chat somebody is reading never gets a hole in the middle.
 */
function capMessages(list: readonly UiMessage[], s: Pick<OfficeState, 'older' | 'complete'>): MessageFields {
  const extra = list.length - MESSAGES_MAX
  if (extra <= 0)
    return {
      messages: list,
      messageIds: new Set(list.map((m) => m.id)),
      older: s.older,
      complete: s.complete,
    }
  const dropped = list.slice(0, extra)
  const messages = list.slice(extra)
  const older = new Map<string, OlderPages>()
  for (const [key, pages] of s.older) {
    const moved = dropped.filter((m) => belongsTo(m, pages.view))
    const all = moved.length > 0 ? [...pages.messages, ...moved] : pages.messages
    older.set(
      key,
      all.length > OLDER_MAX ? { ...pages, messages: [], more: true } : { ...pages, messages: all },
    )
  }
  return { messages, messageIds: new Set(messages.map((m) => m.id)), older, complete: false }
}

/**
 * Joins what the page already had with a snapshot after a reconnect. When they share one of the newest
 * messages nothing was missed in between; otherwise the old part would leave a gap and is dropped.
 */
function joinSnapshot(s: OfficeState, snapshot: readonly UiMessage[]): MessageFields {
  const byId = new Map(snapshot.map((m) => [m.id, m]))
  const fresh = [...byId.values()]
  const complete = fresh.length < SNAPSHOT_NEWEST
  const joined = !complete && fresh.slice(-SNAPSHOT_NEWEST).some((m) => s.messageIds.has(m.id))
  if (!joined) return capMessages(fresh, { older: new Map(), complete })
  return capMessages([...s.messages.filter((m) => !byId.has(m.id)), ...fresh], s)
}

function withDelivery(
  list: readonly UiMessage[],
  id: string,
  patch: Pick<UiMessage, 'delivery' | 'recipients'>,
): readonly UiMessage[] | null {
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i] as UiMessage
    if (m.id !== id) continue
    const next = [...list]
    next[i] = { ...m, ...patch }
    return next
  }
  return null
}

/**
 * Adds a page of older messages. `before` is what the page was asked for: when the chat starts somewhere
 * else by now, the page no longer fits and is ignored.
 */
export function addOlder(
  s: OfficeState,
  view: ChatView,
  before: string | undefined,
  page: HistoryPage,
): OfficeState {
  const key = chatKey(view)
  const have = s.older.get(key)
  const first = messagesOf(have?.messages ?? [], s.messages, view)[0]?.id
  if (before !== undefined && before !== first) return s
  const known = new Set(have?.messages.map((m) => m.id))
  const messages = [...page.messages.filter((m) => !known.has(m.id)), ...(have?.messages ?? [])]
  const older = new Map(s.older)
  older.set(key, { view, messages, more: page.more })
  return { ...s, older, rev: s.rev + 1 }
}

/** Forgets the older pages of a chat, for when it is closed. */
export function dropOlder(s: OfficeState, view: ChatView): OfficeState {
  const key = chatKey(view)
  if (!s.older.has(key)) return s
  const older = new Map(s.older)
  older.delete(key)
  return { ...s, older, rev: s.rev + 1 }
}

function capApprovals(m: Map<string, Approval>): Map<string, Approval> {
  if (m.size <= APPROVALS_MAX) return m
  const settled = [...m.values()]
    .filter((a) => a.status !== 'pending')
    .sort((a, b) => a.createdAt - b.createdAt)
  for (const a of settled) {
    if (m.size <= APPROVALS_MAX) break
    m.delete(a.approvalId)
  }
  return m
}

function capMeetings(m: Map<string, Meeting>): Map<string, Meeting> {
  if (m.size <= MEETINGS_MAX) return m
  const ended = [...m.values()]
    .filter((x) => x.status === 'ended')
    .sort((a, b) => (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt))
  for (const x of ended) {
    if (m.size <= MEETINGS_MAX) break
    m.delete(x.meetingId)
  }
  return m
}

function sortArtifacts(list: ArtifactMeta[]): ArtifactMeta[] {
  return list.sort(
    (a, b) =>
      a.createdAt - b.createdAt || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version - b.version),
  )
}

export function pushToast(s: OfficeState, level: ToastLevel, text: string, wallNow: number): OfficeState {
  const toast: Toast = { id: ++toastSeq, level, text, at: wallNow }
  const toasts = [...s.toasts, toast]
  return { ...s, toasts: toasts.slice(Math.max(0, toasts.length - TOASTS_MAX)), rev: s.rev + 1 }
}

export function dismissToast(s: OfficeState, id: number): OfficeState {
  if (!s.toasts.some((t) => t.id === id)) return s
  return { ...s, toasts: s.toasts.filter((t) => t.id !== id), rev: s.rev + 1 }
}

/** Applies one validated hub frame. `wallNow` stamps toasts. Unknown ids in updates are ignored. */
export function applyFrame(s: OfficeState, f: HubToUiFrame, wallNow: number): OfficeState {
  switch (f.t) {
    case 'snapshot': {
      const art = new Map<string, ArtifactMeta>()
      for (const a of f.artifacts) art.set(artifactKey(a), a)
      return {
        ready: true,
        hub: f.hub,
        demo: f.demo,
        machines: new Map(f.machines.map((m) => [m.deviceId, m])),
        agents: new Map(f.agents.map((a) => [a.agentId, a])),
        meetings: capMeetings(new Map(f.meetings.map((m) => [m.meetingId, m]))),
        approvals: capApprovals(new Map(f.approvals.map((a) => [a.approvalId, a]))),
        ...joinSnapshot(s, f.messages),
        artifacts: sortArtifacts([...art.values()]).slice(-ARTIFACTS_MAX),
        links: f.links,
        policy: f.policy,
        stats: f.stats,
        toasts: s.toasts,
        rev: s.rev + 1,
        epoch: s.epoch + 1,
      }
    }
    case 'machine.update':
      return { ...s, machines: withMap(s.machines, f.machine.deviceId, f.machine), rev: s.rev + 1 }
    case 'agent.update':
      return { ...s, agents: withMap(s.agents, f.agent.agentId, f.agent), rev: s.rev + 1 }
    case 'agent.status': {
      const a = s.agents.get(f.agentId)
      if (!a) return s
      const online = f.status.state === 'offline' ? false : a.online
      return {
        ...s,
        agents: withMap(s.agents, a.agentId, { ...a, status: f.status, online }),
        rev: s.rev + 1,
      }
    }
    case 'agent.removed': {
      if (!s.agents.has(f.agentId)) return s
      const agents = new Map(s.agents)
      agents.delete(f.agentId)
      return { ...s, agents, rev: s.rev + 1 }
    }
    case 'links':
      return { ...s, links: f.links, rev: s.rev + 1 }
    case 'message': {
      if (s.messageIds.has(f.message.id)) return s
      return { ...s, ...capMessages([...s.messages, f.message], s), rev: s.rev + 1 }
    }
    case 'message.delivery': {
      const patch = { delivery: f.delivery, ...(f.recipients ? { recipients: f.recipients } : {}) }
      const messages = withDelivery(s.messages, f.id, patch)
      if (messages) return { ...s, messages, rev: s.rev + 1 }
      const older = new Map(s.older)
      for (const [key, pages] of s.older) {
        const list = withDelivery(pages.messages, f.id, patch)
        if (list) older.set(key, { ...pages, messages: list })
      }
      return { ...s, older, rev: s.rev + 1 }
    }
    case 'meeting.update':
      return {
        ...s,
        meetings: capMeetings(withMap(s.meetings, f.meeting.meetingId, f.meeting)),
        rev: s.rev + 1,
      }
    case 'approval.update':
      return {
        ...s,
        approvals: capApprovals(withMap(s.approvals, f.approval.approvalId, f.approval)),
        rev: s.rev + 1,
      }
    case 'artifact.update': {
      const key = artifactKey(f.artifact)
      const rest = s.artifacts.filter((a) => artifactKey(a) !== key)
      const artifacts = sortArtifacts([...rest, f.artifact])
      return { ...s, artifacts: artifacts.slice(-ARTIFACTS_MAX), rev: s.rev + 1 }
    }
    case 'policy':
      return { ...s, policy: f.policy, rev: s.rev + 1 }
    case 'stats':
      return { ...s, stats: f.stats, rev: s.rev + 1 }
    case 'toast':
      return pushToast(s, f.level, f.text, wallNow)
    case 'result':
      // Answers one request of this page; the store passes it on and the state stays as it is.
      return s
  }
}
