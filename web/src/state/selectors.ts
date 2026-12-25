// Derived views of the office state. Pure.

import type {
  AgentInfo,
  Approval,
  ArtifactMeta,
  MachineInfo,
  Meeting,
  UiMessage,
} from '../../../src/shared/protocol'
import { openQuestions } from '../chat/stream'
import { type ChatView, chatKey, isTeamMessage } from '../chat/views'
import type { OfficeState } from './reducer'

export const IDLE_SLEEP_MS = 2 * 60_000

/** The hub may have messages of this chat from before those the page has. */
export function hasMore(s: OfficeState, view: ChatView): boolean {
  return s.older.get(chatKey(view))?.more ?? !s.complete
}

/** What waits for the person: decisions, computers that want in, and questions agents asked. */
export interface NeedsYou {
  approvals: Approval[]
  machines: MachineInfo[]
  questions: UiMessage[]
  count: number
}

export function needsYou(s: OfficeState, now: number): NeedsYou {
  const approvals = pendingApprovals(s)
  const machines = [...s.machines.values()].filter((m) => m.status === 'pending')
  const questions = openQuestions(s.messages.filter(isTeamMessage), s.agents, now)
  return { approvals, machines, questions, count: approvals.length + machines.length + questions.length }
}

export function approvedMachines(s: OfficeState): MachineInfo[] {
  return [...s.machines.values()]
    .filter((m) => m.status === 'approved')
    .sort((a, b) => a.createdAt - b.createdAt || (a.deviceId < b.deviceId ? -1 : 1))
}

/** Every machine, pending first (they need the operator), then approved, then revoked. */
export function machinesForPanel(s: OfficeState): MachineInfo[] {
  const rank = { pending: 0, approved: 1, revoked: 2 } as const
  return [...s.machines.values()].sort(
    (a, b) =>
      rank[a.status] - rank[b.status] || a.createdAt - b.createdAt || (a.deviceId < b.deviceId ? -1 : 1),
  )
}

export function agentsOf(s: OfficeState, deviceId: string): AgentInfo[] {
  return [...s.agents.values()].filter((a) => a.deviceId === deviceId).sort((a, b) => a.seat - b.seat)
}

/** In the office: online, not reported offline, on an approved machine. */
export function isPresent(s: OfficeState, a: AgentInfo): boolean {
  if (!a.online || a.status.state === 'offline') return false
  return s.machines.get(a.deviceId)?.status === 'approved'
}

export function sortedAgents(s: OfficeState): AgentInfo[] {
  const order = new Map(approvedMachines(s).map((m, i) => [m.deviceId, i]))
  return [...s.agents.values()].sort(
    (a, b) =>
      (order.get(a.deviceId) ?? 999) - (order.get(b.deviceId) ?? 999) ||
      a.seat - b.seat ||
      (a.name < b.name ? -1 : 1),
  )
}

export function isLive(m: Meeting): boolean {
  return m.status === 'active' || m.status === 'paused'
}

export function liveMeetings(s: OfficeState): Meeting[] {
  return [...s.meetings.values()]
    .filter(isLive)
    .sort((a, b) => a.createdAt - b.createdAt || (a.meetingId < b.meetingId ? -1 : 1))
}

/** Agent members still in the meeting, in join order (the hub lists the host first on ties). */
export function activeAgentMembers(m: Meeting): string[] {
  return m.members
    .filter((x) => x.kind === 'agent' && x.leftAt === undefined)
    .sort((a, b) => a.joinedAt - b.joinedAt)
    .map((x) => x.id)
}

/** Those that can be decided here come first, the oldest of them on top. */
export function pendingApprovals(s: OfficeState): Approval[] {
  return [...s.approvals.values()]
    .filter((a) => a.status === 'pending')
    .sort(
      (a, b) => Number(b.kind === 'blocking') - Number(a.kind === 'blocking') || a.createdAt - b.createdAt,
    )
}

export function settledApprovals(s: OfficeState): Approval[] {
  return [...s.approvals.values()]
    .filter((a) => a.status !== 'pending')
    .sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt))
}

/** The approval an agent is waiting on (oldest pending first). */
export function pendingApprovalFor(s: OfficeState, agentId: string): Approval | undefined {
  let best: Approval | undefined
  for (const a of s.approvals.values()) {
    if (a.agentId !== agentId || a.status !== 'pending') continue
    if (!best || a.createdAt < best.createdAt) best = a
  }
  return best
}

export function meetingMessages(s: OfficeState, meetingId: string): UiMessage[] {
  return s.messages.filter((m) => m.to.kind === 'room' && m.to.roomId === meetingId)
}

export function meetingArtifacts(s: OfficeState, meetingId: string): ArtifactMeta[] {
  return s.artifacts.filter((a) => a.roomId === meetingId)
}

export function agentHandle(s: OfficeState, agentId: string): string {
  return s.agents.get(agentId)?.handle ?? agentId
}

export interface Counters {
  machinesOnline: number
  machinesApproved: number
  machinesPending: number
  agentsOnline: number
  agentsTotal: number
  meetingsLive: number
  inMeetings: number
  approvalsPending: number
  messagesToday: number
}

export function counters(s: OfficeState): Counters {
  let machinesOnline = 0
  let machinesApproved = 0
  let machinesPending = 0
  for (const m of s.machines.values()) {
    if (m.status === 'approved') {
      machinesApproved++
      if (m.online) machinesOnline++
    } else if (m.status === 'pending') machinesPending++
  }
  let agentsOnline = 0
  for (const a of s.agents.values()) if (isPresent(s, a)) agentsOnline++
  const live = liveMeetings(s)
  const inMeeting = new Set<string>()
  for (const m of live) for (const id of activeAgentMembers(m)) inMeeting.add(id)
  let approvalsPending = 0
  for (const a of s.approvals.values()) if (a.status === 'pending') approvalsPending++
  return {
    machinesOnline,
    machinesApproved,
    machinesPending,
    agentsOnline,
    agentsTotal: s.agents.size,
    meetingsLive: live.length,
    inMeetings: inMeeting.size,
    approvalsPending,
    messagesToday: s.stats?.messagesToday ?? 0,
  }
}

/** Idle long enough to doze off (zzz). */
export function isDozing(a: AgentInfo, wallNow: number): boolean {
  return a.status.state === 'idle' && wallNow - a.status.since >= IDLE_SLEEP_MS
}

export function levelOf(s: OfficeState, agentId: string): AgentInfo['level'] | undefined {
  return s.policy?.agents[agentId] ?? s.agents.get(agentId)?.level
}
