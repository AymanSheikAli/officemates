import type {
  AgentStatus,
  Approval,
  ApprovalField,
  ApprovalResolution,
  ArtifactMeta,
  Envelope,
  Level,
  LocalPolicy,
  Meeting,
  MessageRecipient,
  Principal,
  Target,
  Vendor,
} from '../shared/protocol'
import { LocalPolicySchema } from '../shared/protocol'
import type { AuditRecord } from './audit'

// What the hub's tables hold, and how a row becomes an object.

// ---------- row shapes ----------

export type DeviceStatus = 'pending' | 'approved' | 'revoked'
export type RoomStatus = 'active' | 'paused' | 'ended'
export type MeetingEndReason = NonNullable<Meeting['endReason']>

export interface DeviceRow {
  id: string
  name: string
  publicKey: string
  fingerprint: string
  hostname: string
  platform: string
  status: DeviceStatus
  version: string
  createdAt: number
  approvedAt: number | null
  revokedAt: number | null
  lastSeenAt: number
  /** The machine's own safety settings as its last auth frame reported them; absent when never reported. */
  localPolicy?: LocalPolicy
}

export interface InviteRow {
  /** Names the invite in the office (list, revoke). Unrelated to the code, which only the hash records. */
  id: string
  codeHash: string
  createdAt: number
  expiresAt: number
  usedAt: number | null
  usedBy: string | null
  autoApprove: boolean
  createdBy: string
}

export interface AgentRow {
  id: string
  deviceId: string
  name: string
  role: string | null
  vendor: Vendor
  mode: 'interactive' | 'resident'
  cwd: string | null
  project: string | null
  model: string | null
  tools: boolean
  seat: number
  /** Operator override; null = policy default. */
  level: Level | null
  createdAt: number
  lastSeenAt: number
  online: boolean
  status: AgentStatus
}

export interface RoomRow {
  id: string
  kind: 'dm' | 'meeting'
  dmKey: string | null
  topic: string | null
  agenda: string | null
  createdBy: Principal
  createdAt: number
  status: RoomStatus
  turns: number
  maxTurns: number
  deadline: number
  lastMessageAt: number
  summary: string | null
  endedAt: number | null
  endReason: MeetingEndReason | null
  warned: boolean
  pausedAt: number | null
  /** Loop detection only looks at agent messages received after this time. */
  loopFloor: number
}

export interface MemberRow {
  roomId: string
  kind: 'agent' | 'operator'
  id: string
  joinedAt: number
  leftAt: number | null
}

export interface StoredMessage {
  envelope: Envelope
  roomId: string | null
  receivedAt: number
}

/** Per-message delivery counts (see DeliveryStatus in the protocol). */
export interface DeliveryCounts {
  recipients: number
  delivered: number
  acked: number
  stalled: number
}

/** A delivery that just passed the stall threshold. */
export interface StalledDelivery {
  messageId: string
  agentId: string
  deviceId: string
  sent: boolean
}

export interface UndeliveredMessage extends StoredMessage {
  roomKind: 'dm' | 'meeting' | null
  roomStatus: RoomStatus | null
  roomTopic: string | null
}

export interface DeliveryCursor {
  receivedAt: number
  rowid: number
}

export interface UndeliveredPageItem extends UndeliveredMessage, DeliveryCursor {
  /** The device's agents the message is still waiting for. */
  recipients: string[]
}

export interface ArtifactOwner {
  deviceId: string
  /** Null for names claimed before the agent was recorded. */
  agentId: string | null
  createdAt: number
  othersMayAdd: boolean
}

export interface ArtifactRecord {
  meta: ArtifactMeta
  content: string
  sig: string
}

export interface SessionRow {
  /** sha256 of the cookie value. */
  idHash: string
  /** Public id: names the session in the office and in audit rows. It cannot sign anyone in. */
  sid: string
  createdAt: number
  /** Whichever comes first: the absolute end, or the idle end counted from the last use. */
  expiresAt: number
  lastSeenAt: number
  /** Client address of the last use. */
  address: string | null
  /** The browser's User-Agent at sign-in, shortened. */
  userAgent: string | null
}

export interface LoginLinkRow {
  tokenHash: string
  createdAt: number
  expiresAt: number
  /** hub (on start), cli, or operator (from the office, for another device). */
  createdBy: string
  usedAt: number | null
  /** The session it created, or why it was cancelled. */
  usedBy: string | null
}

export interface AuditInput {
  ts: number
  actor: string
  action: string
  target?: string | null
  detail?: Record<string, unknown>
}

export type Row = Record<string, unknown>

// ---------- value helpers ----------

export const str = (v: unknown): string => (typeof v === 'string' ? v : String(v ?? ''))
export const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0))
export const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)
export const optNum = (v: unknown): number | null => (typeof v === 'number' ? v : null)
export const json = <T>(v: unknown): T => JSON.parse(str(v)) as T
export const optJson = <T>(v: unknown): T | undefined =>
  typeof v === 'string' ? (JSON.parse(v) as T) : undefined

export function toInvite(r: Row): InviteRow {
  return {
    id: str(r.id),
    codeHash: str(r.code_hash),
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    usedAt: optNum(r.used_at),
    usedBy: optStr(r.used_by),
    autoApprove: num(r.auto_approve) === 1,
    createdBy: str(r.created_by),
  }
}

export function toSession(r: Row): SessionRow {
  return {
    idHash: str(r.id_hash),
    sid: str(r.sid),
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    lastSeenAt: num(r.last_seen_at),
    address: optStr(r.address),
    userAgent: optStr(r.user_agent),
  }
}

export function toLoginLink(r: Row): LoginLinkRow {
  return {
    tokenHash: str(r.token_hash),
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    createdBy: str(r.created_by),
    usedAt: optNum(r.used_at),
    usedBy: optStr(r.used_by),
  }
}

export function toDevice(r: Row): DeviceRow {
  const d: DeviceRow = {
    id: str(r.id),
    name: str(r.name),
    publicKey: str(r.public_key),
    fingerprint: str(r.fingerprint),
    hostname: str(r.hostname),
    platform: str(r.platform),
    status: str(r.status) as DeviceStatus,
    version: str(r.version),
    createdAt: num(r.created_at),
    approvedAt: optNum(r.approved_at),
    revokedAt: optNum(r.revoked_at),
    lastSeenAt: num(r.last_seen_at),
  }
  const policy = parseLocalPolicy(r.local_policy_json)
  if (policy) d.localPolicy = policy
  return d
}

/** A stored local policy, or undefined when absent or not valid (a newer or damaged row). */
function parseLocalPolicy(v: unknown): LocalPolicy | undefined {
  if (typeof v !== 'string') return undefined
  try {
    const parsed = LocalPolicySchema.safeParse(JSON.parse(v))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function toAgent(r: Row): AgentRow {
  return {
    id: str(r.id),
    deviceId: str(r.device_id),
    name: str(r.name),
    role: optStr(r.role),
    vendor: str(r.vendor) as Vendor,
    mode: str(r.mode) as AgentRow['mode'],
    cwd: optStr(r.cwd),
    project: optStr(r.project),
    model: optStr(r.model),
    tools: num(r.tools) === 1,
    seat: num(r.seat),
    level: optStr(r.level) as Level | null,
    createdAt: num(r.created_at),
    lastSeenAt: num(r.last_seen_at),
    online: num(r.online) === 1,
    status: json<AgentStatus>(r.status_json),
  }
}

export function toRoom(r: Row): RoomRow {
  return {
    id: str(r.id),
    kind: str(r.kind) as RoomRow['kind'],
    dmKey: optStr(r.dm_key),
    topic: optStr(r.topic),
    agenda: optStr(r.agenda),
    createdBy: json<Principal>(r.created_by_json),
    createdAt: num(r.created_at),
    status: str(r.status) as RoomStatus,
    turns: num(r.turns),
    maxTurns: num(r.max_turns),
    deadline: num(r.deadline),
    lastMessageAt: num(r.last_message_at),
    summary: optStr(r.summary),
    endedAt: optNum(r.ended_at),
    endReason: optStr(r.end_reason) as MeetingEndReason | null,
    warned: num(r.warned) === 1,
    pausedAt: optNum(r.paused_at),
    loopFloor: num(r.loop_floor),
  }
}

export function toMember(r: Row): MemberRow {
  return {
    roomId: str(r.room_id),
    kind: str(r.member_kind) as MemberRow['kind'],
    id: str(r.member_id),
    joinedAt: num(r.joined_at),
    leftAt: optNum(r.left_at),
  }
}

export function toEnvelope(r: Row): Envelope {
  const env: Envelope = {
    v: 1,
    id: str(r.id),
    ts: num(r.ts),
    from: json<Principal>(r.from_json),
    to: json<Target>(r.to_json),
    type: str(r.type) as Envelope['type'],
    text: str(r.text),
    sig: str(r.sig),
  }
  const replyTo = optStr(r.reply_to)
  if (replyTo !== null) env.replyTo = replyTo
  const artifact = optJson<NonNullable<Envelope['artifact']>>(r.artifact_json)
  if (artifact) env.artifact = artifact
  const redactions = optJson<NonNullable<Envelope['redactions']>>(r.redactions_json)
  if (redactions) env.redactions = redactions
  return env
}

export function toStoredMessage(r: Row): StoredMessage {
  return { envelope: toEnvelope(r), roomId: optStr(r.room_id), receivedAt: num(r.received_at) }
}

/**
 * Who names and budgets belong to: a machine with all of its agents, or one linked app. Linked apps share a
 * machine record of the hub, but they are strangers to each other.
 */
export type Party = { deviceId: string } | { agentId: string }

/** Where a principal stored as JSON names that party, and what it says there. */
export const partyPath = (p: Party): [path: string, value: string] =>
  'agentId' in p ? ['$.agentId', p.agentId] : ['$.deviceId', p.deviceId]

/** How far one delivery is. The state words are the ones of DeliveryStatus, for a single recipient. */
export function toRecipient(r: Row): MessageRecipient {
  const givenUp = optNum(r.given_up_at) !== null
  const acked = optNum(r.acked_at) !== null && !givenUp
  const recipient: MessageRecipient = {
    agentId: str(r.agent_id),
    state: acked ? 'acked' : optNum(r.sent_at) !== null ? 'delivered' : 'queued',
  }
  if (givenUp || (!acked && optNum(r.stalled_at) !== null)) recipient.stalled = true
  return recipient
}

export function toArtifactMeta(r: Row): ArtifactMeta {
  const meta: ArtifactMeta = {
    name: str(r.name),
    version: num(r.version),
    mime: str(r.mime),
    size: num(r.size),
    sha256: str(r.sha256),
    by: json<Principal>(r.by_json),
    createdAt: num(r.created_at),
  }
  const roomId = optStr(r.room_id)
  if (roomId !== null) meta.roomId = roomId
  const note = optStr(r.note)
  if (note !== null) meta.note = note
  return meta
}

export function toApproval(r: Row): Approval {
  const a: Approval = {
    approvalId: str(r.id),
    agentId: str(r.agent_id),
    kind: str(r.kind) as Approval['kind'],
    tool: str(r.tool),
    summary: str(r.summary),
    detail: str(r.detail),
    reasons: json<string[]>(r.reasons_json),
    expiresAt: num(r.expires_at),
    deviceId: str(r.device_id),
    status: str(r.status) as Approval['status'],
    createdAt: num(r.created_at),
  }
  const fields = optStr(r.fields_json)
  if (fields !== null) a.fields = json<ApprovalField[]>(fields)
  const complete = optNum(r.complete)
  if (complete !== null) a.complete = complete === 1
  const inputSha256 = optStr(r.input_sha256)
  if (inputSha256 !== null) a.inputSha256 = inputSha256
  const triggeredBy = optStr(r.triggered_by)
  if (triggeredBy !== null) a.triggeredBy = triggeredBy
  const triggeredByLabel = optStr(r.triggered_by_label)
  if (triggeredByLabel !== null) a.triggeredByLabel = triggeredByLabel
  if (optNum(r.in_window) === 1) a.inWindow = true
  const decidedAt = optNum(r.decided_at)
  if (decidedAt !== null) a.decidedAt = decidedAt
  const decidedBy = optStr(r.decided_by)
  if (decidedBy !== null) a.decidedBy = decidedBy
  const resolution = approvalResolution(a)
  if (resolution) a.resolution = resolution
  return a
}

/** `decidedBy` of an approval that nobody waits for any more, because the machine's daemon was restarted. */
export const LOST_BY_MACHINE = 'restart'

/**
 * Why a settled approval ended. Machines cancel one that the agent also asks in its own window once it was
 * answered there, and any other when the agent no longer waits for it (turn interrupted, session gone); the hub
 * cancels on its own only when it revokes the machine.
 */
export function approvalResolution(
  a: Pick<Approval, 'kind' | 'status' | 'decidedBy' | 'inWindow'>,
): ApprovalResolution | undefined {
  switch (a.status) {
    case 'pending':
      return undefined
    case 'allowed':
      return 'allowed by operator'
    case 'denied':
      return 'denied by operator'
    case 'expired':
      return 'expired'
    case 'cancelled':
      if (a.decidedBy === 'system') return 'machine revoked'
      if (a.decidedBy === LOST_BY_MACHINE) return 'withdrawn by agent'
      return a.kind === 'terminal' || a.inWindow ? 'answered in terminal' : 'withdrawn by agent'
  }
}

export function toAudit(r: Row): AuditRecord {
  return {
    seq: num(r.seq),
    ts: num(r.ts),
    actor: str(r.actor),
    action: str(r.action),
    target: optStr(r.target),
    detail: json<Record<string, unknown>>(r.detail_json),
    prevHash: str(r.prev_hash),
    hash: str(r.hash),
  }
}

export const statusJson = (s: AgentStatus): string => JSON.stringify(s)
