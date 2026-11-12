// Applies the hub's snapshot and delta frames to an immutable office state. Pure and DOM-free: the store,
// the fixture feed and the unit tests all go through applyFrame.

import type {
  AgentInfo,
  Approval,
  ArtifactMeta,
  HubInfo,
  HubToUiFrame,
  MachineInfo,
  Meeting,
  PolicyBundle,
  Stats,
  UiMessage,
} from '../../../src/shared/protocol'

export const MESSAGES_MAX = 600
export const ARTIFACTS_MAX = 300
export const APPROVALS_MAX = 300
export const MEETINGS_MAX = 120
export const TOASTS_MAX = 4

export type ToastLevel = 'info' | 'warn' | 'error'

export interface Toast {
  id: number
  level: ToastLevel
  text: string
  /** Wall-clock ms when it was shown. */
  at: number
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
  /** Oldest first, deduplicated by id. */
  messages: readonly UiMessage[]
  messageIds: ReadonlySet<string>
  /** Oldest first. */
  artifacts: readonly ArtifactMeta[]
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
    artifacts: [],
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

function capMessages(list: UiMessage[]): UiMessage[] {
  return list.length > MESSAGES_MAX ? list.slice(list.length - MESSAGES_MAX) : list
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

/** Applies one validated hub frame. `wallNow` stamps toasts. Unknown ids in deltas are ignored. */
export function applyFrame(s: OfficeState, f: HubToUiFrame, wallNow: number): OfficeState {
  switch (f.t) {
    case 'snapshot': {
      const messages: UiMessage[] = []
      const ids = new Set<string>()
      for (const m of f.messages) {
        if (ids.has(m.id)) continue
        ids.add(m.id)
        messages.push(m)
      }
      const capped = capMessages(messages)
      const keptIds = capped.length === messages.length ? ids : new Set(capped.map((m) => m.id))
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
        messages: capped,
        messageIds: keptIds,
        artifacts: sortArtifacts([...art.values()]).slice(-ARTIFACTS_MAX),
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
    case 'message': {
      if (s.messageIds.has(f.message.id)) return s
      const messages = capMessages([...s.messages, f.message])
      let messageIds: Set<string>
      if (messages.length === s.messages.length + 1) {
        messageIds = new Set(s.messageIds)
        messageIds.add(f.message.id)
      } else messageIds = new Set(messages.map((m) => m.id))
      return { ...s, messages, messageIds, rev: s.rev + 1 }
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
  }
}
