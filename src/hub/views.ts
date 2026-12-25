import {
  type AgentInfo,
  type AgentUsage,
  type Approval,
  type DeliveryStatus,
  type Level,
  type MachineInfo,
  type Meeting,
  type MeetingMember,
  type MessageRecipient,
  type Principal,
  RECIPIENTS_MAX,
  type Target,
  type UiMessage,
} from '../shared/protocol'
import type { AgentRow, DeliveryCounts, DeviceRow, MemberRow, RoomRow, StoredMessage } from './db'
import { isTeamRoom } from './team'

// Row -> protocol shape mappers. Optional fields are omitted (never null) so frames pass the strict schemas.

export const SYSTEM_LABEL = 'officemates'
export const OPERATOR_LABEL = 'operator'
const MEMBERS_MAX = 100
/** Longest `toLabel` a browser accepts. */
const TO_LABEL_MAX = 200

export function machineInfo(d: DeviceRow, online: boolean, now: number): MachineInfo {
  return {
    deviceId: d.id,
    name: d.name,
    hostname: d.hostname.slice(0, 255),
    platform: d.platform.slice(0, 40),
    publicKey: d.publicKey,
    fingerprint: d.fingerprint,
    status: d.status,
    online,
    version: d.version.slice(0, 40),
    createdAt: d.createdAt,
    lastSeenAt: online ? now : d.lastSeenAt,
  }
}

/**
 * The operator's view of a machine: with what it says it enforces on itself (for display, the hub never acts
 * on it). Other machines are not told how permissive this one is, and machines on 0.1 refuse the field.
 */
export function uiMachineInfo(d: DeviceRow, online: boolean, now: number): MachineInfo {
  const info = machineInfo(d, online, now)
  return d.localPolicy ? { ...info, localPolicy: d.localPolicy } : info
}

export function agentHandle(agentName: string, machineName: string): string {
  return `${agentName}@${machineName}`
}

export function agentInfo(a: AgentRow, machineName: string, defaultLevel: Level): AgentInfo {
  const info: AgentInfo = {
    agentId: a.id,
    name: a.name,
    vendor: a.vendor,
    mode: a.mode,
    capabilities: { tools: a.tools },
    deviceId: a.deviceId,
    handle: agentHandle(a.name, machineName),
    online: a.online,
    status: a.status,
    seat: a.seat,
    level: a.level ?? defaultLevel,
    lastSeenAt: a.lastSeenAt,
  }
  if (a.role !== null) info.role = a.role
  if (a.cwd !== null) info.cwd = a.cwd
  if (a.project !== null) info.project = a.project
  if (a.model !== null) info.model = a.model
  return info
}

/** The operator's view of an agent: the shared shape plus today's token counters. */
export function uiAgentInfo(info: AgentInfo, usage: AgentUsage | undefined): AgentInfo {
  return usage ? { ...info, usage } : info
}

export function meetingView(r: RoomRow, members: readonly MemberRow[]): Meeting {
  const m: Meeting = {
    meetingId: r.id,
    topic: r.topic ?? '',
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    status: r.status,
    members: members.slice(-MEMBERS_MAX).map(memberView),
    turns: r.turns,
    maxTurns: r.maxTurns,
    deadline: r.deadline,
    lastMessageAt: r.lastMessageAt,
  }
  if (r.agenda !== null) m.agenda = r.agenda
  if (r.summary !== null) m.summary = r.summary
  if (r.endedAt !== null) m.endedAt = r.endedAt
  if (r.endReason !== null) m.endReason = r.endReason
  return m
}

function memberView(m: MemberRow): MeetingMember {
  const v: MeetingMember = { kind: m.kind, id: m.id, joinedAt: m.joinedAt }
  if (m.leftAt !== null) v.leftAt = m.leftAt
  return v
}

/** Resolves agent ids to handles (`name@machine`). */
export type HandleLookup = (agentId: string) => string | undefined

export function principalLabel(p: Principal, handles: HandleLookup): string {
  switch (p.kind) {
    case 'agent':
      return handles(p.agentId) ?? p.agentId
    case 'operator':
      return OPERATOR_LABEL
    case 'system':
      return SYSTEM_LABEL
  }
}

function targetLabel(t: Target, handles: HandleLookup, roomTopic: string | undefined): string {
  if (t.kind === 'agent') return handles(t.agentId) ?? t.agentId
  return roomTopic ?? t.roomId
}

/** Characters of a field that are kept for the history once a request is settled. */
const SETTLED_FIELD_MAX = 2000

/** A settled request as a new page loads it: without the length of what it asked for. */
export function settledApproval(a: Approval): Approval {
  if (a.status === 'pending' || !a.fields) return a
  const fields = a.fields.map((f) =>
    f.value.length > SETTLED_FIELD_MAX
      ? { ...f, value: f.value.slice(0, SETTLED_FIELD_MAX), truncated: true }
      : f,
  )
  return { ...a, fields }
}

export interface RoomInfo {
  kind: 'dm' | 'meeting' | null
  topic: string | null
}

/** Topic is only meaningful for meetings; DM rooms are an internal detail. */
export function roomTopicOf(room: RoomInfo | undefined): string | undefined {
  return room?.kind === 'meeting' && room.topic ? room.topic : undefined
}

/** Undefined when nobody receives the message (nothing to track). */
export function deliveryStatus(c: DeliveryCounts | undefined): DeliveryStatus | undefined {
  if (!c || c.recipients === 0) return undefined
  const state = c.acked >= c.recipients ? 'acked' : c.delivered >= c.recipients ? 'delivered' : 'queued'
  const status: DeliveryStatus = { state, recipients: c.recipients, delivered: c.delivered, acked: c.acked }
  if (c.stalled > 0) status.stalled = true
  return status
}

/** "api@db, web@mac and 3 more": as many whole names as fit in `max` characters. */
export function handleList(agentIds: readonly string[], handles: HandleLookup, max: number): string {
  const names = agentIds.map((id) => handles(id) ?? id)
  let shown = names.length
  for (;;) {
    const rest = names.length - shown
    const text = names.slice(0, shown).join(', ') + (rest > 0 ? ` and ${rest} more` : '')
    if (text.length <= max || shown <= 1) return text.slice(0, max)
    shown--
  }
}

/** Who a team chat message is for: the agents the operator picked, or the operator. */
function teamLabel(m: StoredMessage, handles: HandleLookup, recipients: readonly MessageRecipient[]): string {
  if (m.envelope.from.kind === 'agent') return OPERATOR_LABEL
  return handleList(
    recipients.map((r) => r.agentId),
    handles,
    TO_LABEL_MAX,
  )
}

export function uiMessage(
  m: StoredMessage,
  room: RoomInfo | undefined,
  handles: HandleLookup,
  progress: { delivery?: DeliveryStatus; recipients?: readonly MessageRecipient[] } = {},
): UiMessage {
  const { from, to } = m.envelope
  const roomTopic = roomTopicOf(room)
  const recipients = progress.recipients ?? []
  const msg: UiMessage = {
    ...m.envelope,
    fromLabel: principalLabel(from, handles).slice(0, 120),
    toLabel:
      to.kind === 'room' && isTeamRoom(to.roomId)
        ? teamLabel(m, handles, recipients)
        : targetLabel(to, handles, roomTopic).slice(0, TO_LABEL_MAX),
  }
  if (roomTopic !== undefined) msg.roomTopic = roomTopic
  // A notice to one agent (meeting invite, loop pause) still belongs to a room the UI may show it in.
  if (from.kind === 'system' && to.kind === 'agent' && m.roomId !== null) msg.roomId = m.roomId
  if (progress.delivery) msg.delivery = progress.delivery
  if (from.kind === 'operator') msg.recipients = recipients.slice(0, RECIPIENTS_MAX)
  return msg
}
