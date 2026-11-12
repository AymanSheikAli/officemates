import { z } from 'zod'
import { ID_PATTERNS, NAME_PATTERN } from './ids'
import { DEFAULTS, LIMITS } from './limits'
import { CLEAN_TEXT_MESSAGE, isCleanText } from './text'

// ---------- primitives ----------

export const AgentIdSchema = z.string().regex(ID_PATTERNS.agent)
export const DeviceIdSchema = z.string().regex(ID_PATTERNS.device)
export const OperatorIdSchema = z.string().regex(ID_PATTERNS.operator)
export const MessageIdSchema = z.string().regex(ID_PATTERNS.message)
export const RoomIdSchema = z.string().regex(ID_PATTERNS.room)
export const ApprovalIdSchema = z.string().regex(ID_PATTERNS.approval)
export const NameSchema = z.string().regex(NAME_PATTERN)
export const PublicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const SigSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/)
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const ArtifactNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
export const MimeSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/)
export const TimestampSchema = z.number().int().nonnegative()
export const ReqIdSchema = z.string().min(1).max(64)

/**
 * Free text a machine sends: no control characters, no unpaired surrogates. Hub -> device schemas stay
 * lenient so rows stored by an older hub never make a frame unreadable.
 */
export const lineText = (max: number, min = 0) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => isCleanText(s), CLEAN_TEXT_MESSAGE)
/** As lineText, with tabs and newlines allowed (message text, agendas, summaries). */
export const multilineText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => isCleanText(s, true), CLEAN_TEXT_MESSAGE)

export const VendorSchema = z.enum(['claude-code', 'codex', 'gemini', 'opencode', 'cursor', 'other'])
export type Vendor = z.infer<typeof VendorSchema>

export const LevelSchema = z.enum(['observe', 'collaborate', 'trusted'])
export type Level = z.infer<typeof LevelSchema>

export const LEVEL_RANK: Record<Level, number> = { observe: 0, collaborate: 1, trusted: 2 }

// ---------- envelope ----------

export const PrincipalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), agentId: AgentIdSchema, deviceId: DeviceIdSchema }).strict(),
  z.object({ kind: z.literal('operator'), operatorId: OperatorIdSchema }).strict(),
  z.object({ kind: z.literal('system') }).strict(),
])
export type Principal = z.infer<typeof PrincipalSchema>

export const TargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), agentId: AgentIdSchema }).strict(),
  z.object({ kind: z.literal('room'), roomId: RoomIdSchema }).strict(),
])
export type Target = z.infer<typeof TargetSchema>

export const MessageTypeSchema = z.enum(['chat', 'ask', 'answer', 'artifact', 'system'])
export type MessageType = z.infer<typeof MessageTypeSchema>

export const ArtifactRefSchema = z
  .object({
    name: ArtifactNameSchema,
    version: z.number().int().positive(),
    mime: MimeSchema,
    size: z.number().int().nonnegative().max(LIMITS.ARTIFACT_MAX),
    sha256: Sha256HexSchema,
  })
  .strict()
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>

export const RedactionsSchema = z
  .object({
    count: z.number().int().nonnegative(),
    kinds: z.array(z.string().max(40)).max(50),
  })
  .strict()
export type Redactions = z.infer<typeof RedactionsSchema>

export const EnvelopeSchema = z
  .object({
    v: z.literal(1),
    id: MessageIdSchema,
    ts: TimestampSchema,
    from: PrincipalSchema,
    to: TargetSchema,
    type: MessageTypeSchema,
    replyTo: MessageIdSchema.optional(),
    text: z.string().max(LIMITS.TEXT_MAX),
    artifact: ArtifactRefSchema.optional(),
    redactions: RedactionsSchema.optional(),
    sig: SigSchema,
  })
  .strict()
export type Envelope = z.infer<typeof EnvelopeSchema>
export type UnsignedEnvelope = Omit<Envelope, 'sig'>
/** An envelope as a machine sends it (msg.send). */
export const OutgoingEnvelopeSchema = EnvelopeSchema.extend({ text: multilineText(LIMITS.TEXT_MAX) })

// ---------- shared data shapes ----------

export const ActivitySchema = z
  .object({
    kind: z.enum(['bash', 'edit', 'read', 'search', 'web', 'think', 'tool', 'message']),
    label: z.string().max(LIMITS.ACTIVITY_LABEL_MAX),
  })
  .strict()
export type Activity = z.infer<typeof ActivitySchema>

export const AgentStatusSchema = z
  .object({
    state: z.enum(['idle', 'working', 'waiting', 'offline']),
    activity: ActivitySchema.optional(),
    note: z.string().max(LIMITS.STATUS_NOTE_MAX).optional(),
    since: TimestampSchema,
  })
  .strict()
export type AgentStatus = z.infer<typeof AgentStatusSchema>
/** AgentStatus as a machine reports it (agent.status). */
export const AgentStatusInSchema = AgentStatusSchema.extend({
  activity: ActivitySchema.extend({ label: lineText(LIMITS.ACTIVITY_LABEL_MAX) }).optional(),
  note: lineText(LIMITS.STATUS_NOTE_MAX).optional(),
})

export const AgentModeSchema = z.enum(['interactive', 'resident'])

const AgentFieldsSchema = z
  .object({
    agentId: AgentIdSchema,
    name: NameSchema,
    role: z.string().max(LIMITS.ROLE_MAX).optional(),
    vendor: VendorSchema,
    mode: AgentModeSchema,
    cwd: z.string().max(1024).optional(),
    project: z.string().max(200).optional(),
    model: z.string().max(100).optional(),
    capabilities: z.object({ tools: z.boolean() }).strict(),
  })
  .strict()
/** What a machine registers (agent.upsert). */
export const AgentUpsertSchema = AgentFieldsSchema.extend({
  role: lineText(LIMITS.ROLE_MAX).optional(),
  cwd: lineText(1024).optional(),
  project: lineText(200).optional(),
  model: lineText(100).optional(),
})
export type AgentUpsert = z.infer<typeof AgentUpsertSchema>

/** Tokens an agent's machine reported (`usage` frames) for one hub-local day. */
export const AgentUsageSchema = z
  .object({
    /** Hub-local day (YYYY-MM-DD) the counters belong to; a UI showing "today" ignores another day. */
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
    /** Sum of the four, the figure stats.tokensToday adds up. */
    tokens: z.number().int().nonnegative(),
  })
  .strict()
export type AgentUsage = z.infer<typeof AgentUsageSchema>

export const AgentInfoSchema = AgentFieldsSchema.extend({
  deviceId: DeviceIdSchema,
  handle: z.string().max(100),
  online: z.boolean(),
  status: AgentStatusSchema,
  seat: z.number().int().nonnegative(),
  level: LevelSchema,
  lastSeenAt: TimestampSchema,
  /** Operator UI only, and only once the agent reported usage today. */
  usage: AgentUsageSchema.optional(),
})
export type AgentInfo = z.infer<typeof AgentInfoSchema>

export const MachineInfoSchema = z
  .object({
    deviceId: DeviceIdSchema,
    name: NameSchema,
    hostname: z.string().max(255),
    platform: z.string().max(40),
    publicKey: PublicKeySchema,
    fingerprint: z.string().max(40),
    status: z.enum(['pending', 'approved', 'revoked']),
    online: z.boolean(),
    version: z.string().max(40),
    createdAt: TimestampSchema,
    lastSeenAt: TimestampSchema,
  })
  .strict()
export type MachineInfo = z.infer<typeof MachineInfoSchema>

export const MeetingMemberSchema = z
  .object({
    kind: z.enum(['agent', 'operator']),
    id: z.string().max(40),
    joinedAt: TimestampSchema,
    leftAt: TimestampSchema.optional(),
  })
  .strict()
export type MeetingMember = z.infer<typeof MeetingMemberSchema>

export const MeetingEndReasonSchema = z.enum([
  'ended',
  'max-turns',
  'max-duration',
  'idle',
  'loop',
  'operator',
])

export const MeetingSchema = z
  .object({
    meetingId: RoomIdSchema,
    topic: z.string().max(LIMITS.TOPIC_MAX),
    agenda: z.string().max(LIMITS.AGENDA_MAX).optional(),
    createdBy: PrincipalSchema,
    createdAt: TimestampSchema,
    status: z.enum(['active', 'paused', 'ended']),
    members: z.array(MeetingMemberSchema).max(100),
    turns: z.number().int().nonnegative(),
    maxTurns: z.number().int().positive(),
    deadline: TimestampSchema,
    lastMessageAt: TimestampSchema,
    summary: z.string().max(LIMITS.SUMMARY_MAX).optional(),
    endedAt: TimestampSchema.optional(),
    endReason: MeetingEndReasonSchema.optional(),
  })
  .strict()
export type Meeting = z.infer<typeof MeetingSchema>

export const ArtifactMetaSchema = z
  .object({
    name: ArtifactNameSchema,
    version: z.number().int().positive(),
    mime: MimeSchema,
    size: z.number().int().nonnegative(),
    sha256: Sha256HexSchema,
    by: PrincipalSchema,
    roomId: RoomIdSchema.optional(),
    note: z.string().max(500).optional(),
    createdAt: TimestampSchema,
  })
  .strict()
export type ArtifactMeta = z.infer<typeof ArtifactMetaSchema>

export const ApprovalKindSchema = z.enum(['blocking', 'terminal'])

export const ApprovalRequestSchema = z
  .object({
    approvalId: ApprovalIdSchema,
    agentId: AgentIdSchema,
    kind: ApprovalKindSchema,
    tool: z.string().max(100),
    summary: z.string().max(200),
    detail: z.string().max(4000),
    reasons: z.array(z.string().max(200)).max(10),
    triggeredBy: MessageIdSchema.optional(),
    expiresAt: TimestampSchema,
  })
  .strict()
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>

/** How a settled approval ended, in words a UI can show as they are. */
export const ApprovalResolutionSchema = z.enum([
  'allowed by operator',
  'denied by operator',
  'answered in terminal',
  'withdrawn by agent',
  'expired',
  'machine revoked',
])
export type ApprovalResolution = z.infer<typeof ApprovalResolutionSchema>

export const ApprovalSchema = ApprovalRequestSchema.extend({
  deviceId: DeviceIdSchema,
  status: z.enum(['pending', 'allowed', 'denied', 'expired', 'cancelled']),
  createdAt: TimestampSchema,
  decidedAt: TimestampSchema.optional(),
  decidedBy: z.string().max(40).optional(),
  /** Set once the approval is no longer pending. */
  resolution: ApprovalResolutionSchema.optional(),
})
export type Approval = z.infer<typeof ApprovalSchema>

export const PolicyBundleSchema = z
  .object({
    defaultLevel: LevelSchema,
    agents: z.record(z.string(), LevelSchema),
    operatorTrust: z.enum(['user', 'peer']),
    meeting: z
      .object({
        maxTurns: z.number().int().min(2).max(500),
        maxMinutes: z
          .number()
          .int()
          .min(1)
          .max(24 * 60),
        idleMinutes: z
          .number()
          .int()
          .min(1)
          .max(24 * 60),
      })
      .strict(),
    rate: z.object({ perAgentPerMinute: z.number().int().min(1).max(600) }).strict(),
    paused: z.boolean(),
  })
  .strict()
export type PolicyBundle = z.infer<typeof PolicyBundleSchema>

export const DEFAULT_POLICY: PolicyBundle = {
  defaultLevel: 'collaborate',
  agents: {},
  operatorTrust: 'user',
  meeting: {
    maxTurns: DEFAULTS.MEETING_MAX_TURNS,
    maxMinutes: DEFAULTS.MEETING_MAX_MINUTES,
    idleMinutes: DEFAULTS.MEETING_IDLE_MINUTES,
  },
  rate: { perAgentPerMinute: DEFAULTS.RATE_PER_AGENT_PER_MINUTE },
  paused: false,
}

/**
 * Where a message stands with its recipients. `queued`: stored, not yet on the machine (offline, or held by
 * a pause). `delivered`: on the machine, the agent has not taken it yet. `acked`: the machine handed it to the
 * agent (or dropped it). With several recipients the state is the least advanced one.
 */
export const DeliveryStateSchema = z.enum(['queued', 'delivered', 'acked'])
export type DeliveryState = z.infer<typeof DeliveryStateSchema>

export const DeliveryStatusSchema = z
  .object({
    state: DeliveryStateSchema,
    recipients: z.number().int().nonnegative(),
    /** Recipients whose machine has the message (acked ones included). */
    delivered: z.number().int().nonnegative(),
    acked: z.number().int().nonnegative(),
    /** Some recipient left it unacknowledged for more than 5 minutes (the operator got a toast). */
    stalled: z.boolean().optional(),
  })
  .strict()
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>

export const UiMessageSchema = EnvelopeSchema.extend({
  fromLabel: z.string().max(120),
  toLabel: z.string().max(200),
  roomTopic: z.string().max(LIMITS.TOPIC_MAX).optional(),
  /** On system notices addressed to an agent: the room the notice is about (a meeting, or a DM pair). */
  roomId: RoomIdSchema.optional(),
  /** Absent when no agent receives the message. */
  delivery: DeliveryStatusSchema.optional(),
})
export type UiMessage = z.infer<typeof UiMessageSchema>

export const HubInfoSchema = z
  .object({
    id: z.string().max(40),
    name: z.string().max(100),
    publicKey: PublicKeySchema,
    version: z.string().max(40),
  })
  .strict()
export type HubInfo = z.infer<typeof HubInfoSchema>

/** Largest token count one usage frame may report per field. */
export const USAGE_DELTA_MAX = 10_000_000

export const UsageDeltaSchema = z
  .object({
    input: z.number().int().nonnegative().max(USAGE_DELTA_MAX),
    output: z.number().int().nonnegative().max(USAGE_DELTA_MAX),
    cacheRead: z.number().int().nonnegative().max(USAGE_DELTA_MAX),
    cacheWrite: z.number().int().nonnegative().max(USAGE_DELTA_MAX),
  })
  .strict()
export type UsageDelta = z.infer<typeof UsageDeltaSchema>

/** Fields covered by the artifact.put signature (content itself is bound through sha256). */
export function artifactSigningPayload(p: {
  by: Principal
  name: string
  mime: string
  sha256: string
  roomId?: string
  note?: string
}): Record<string, unknown> {
  return { by: p.by, name: p.name, mime: p.mime, sha256: p.sha256, roomId: p.roomId, note: p.note }
}

// ---------- device -> hub frames ----------

const withReq = { reqId: ReqIdSchema.optional() }

export const DeviceToHubFrameSchema = z.discriminatedUnion('t', [
  z
    .object({
      t: z.literal('auth'),
      deviceId: DeviceIdSchema,
      ts: TimestampSchema,
      sig: SigSchema,
      version: lineText(40),
      hostname: lineText(255),
      platform: lineText(40),
    })
    .strict(),
  z.object({ t: z.literal('agent.upsert'), ...withReq, agent: AgentUpsertSchema }).strict(),
  z.object({ t: z.literal('agent.remove'), ...withReq, agentId: AgentIdSchema }).strict(),
  z.object({ t: z.literal('agent.status'), agentId: AgentIdSchema, status: AgentStatusInSchema }).strict(),
  z.object({ t: z.literal('msg.send'), ...withReq, envelope: OutgoingEnvelopeSchema }).strict(),
  z.object({ t: z.literal('msg.ack'), ids: z.array(MessageIdSchema).max(LIMITS.ACK_BATCH_MAX) }).strict(),
  z
    .object({
      t: z.literal('meeting.start'),
      ...withReq,
      by: AgentIdSchema,
      topic: lineText(LIMITS.TOPIC_MAX, 1),
      agenda: multilineText(LIMITS.AGENDA_MAX).optional(),
      invite: z.array(AgentIdSchema).max(LIMITS.MEETING_INVITE_MAX),
    })
    .strict(),
  z
    .object({ t: z.literal('meeting.join'), ...withReq, meetingId: RoomIdSchema, agentId: AgentIdSchema })
    .strict(),
  z
    .object({ t: z.literal('meeting.leave'), ...withReq, meetingId: RoomIdSchema, agentId: AgentIdSchema })
    .strict(),
  z
    .object({
      t: z.literal('meeting.end'),
      ...withReq,
      meetingId: RoomIdSchema,
      by: AgentIdSchema,
      summary: multilineText(LIMITS.SUMMARY_MAX).optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('artifact.put'),
      ...withReq,
      by: AgentIdSchema,
      name: ArtifactNameSchema,
      mime: MimeSchema,
      content: z.string().max(LIMITS.ARTIFACT_MAX),
      roomId: RoomIdSchema.optional(),
      note: lineText(500).optional(),
      sig: SigSchema,
    })
    .strict(),
  z
    .object({
      t: z.literal('artifact.get'),
      ...withReq,
      name: ArtifactNameSchema,
      version: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ t: z.literal('approval.request'), ...withReq, approval: ApprovalRequestSchema }).strict(),
  z.object({ t: z.literal('approval.cancel'), approvalId: ApprovalIdSchema }).strict(),
  z.object({ t: z.literal('usage'), agentId: AgentIdSchema, delta: UsageDeltaSchema }).strict(),
  z.object({ t: z.literal('ping') }).strict(),
])
export type DeviceToHubFrame = z.infer<typeof DeviceToHubFrameSchema>

// ---------- hub -> device frames ----------

export const HubToDeviceFrameSchema = z.discriminatedUnion('t', [
  z
    .object({
      t: z.literal('challenge'),
      nonce: z.string().max(100),
      hubId: z.string().max(40),
      ts: TimestampSchema,
      hubSig: SigSchema,
    })
    .strict(),
  z
    .object({
      t: z.literal('welcome'),
      deviceId: DeviceIdSchema,
      hub: HubInfoSchema,
      peers: z.array(MachineInfoSchema),
      agents: z.array(AgentInfoSchema),
      meetings: z.array(MeetingSchema),
      /**
       * Set when the office is too large for one frame: every open meeting's id. `agents` and `meetings` then
       * hold only part of the office; the rest follows as agent.update and meeting.update frames.
       */
      openMeetings: z.array(RoomIdSchema).optional(),
      policy: PolicyBundleSchema,
      /** Hub signature over signedFramePayload(deviceId, frame, challenge nonce). */
      sig: SigSchema.optional(),
    })
    .strict(),
  z.object({ t: z.literal('ok'), reqId: ReqIdSchema, data: z.unknown().optional() }).strict(),
  z
    .object({
      t: z.literal('error'),
      reqId: ReqIdSchema.optional(),
      code: z.string().max(40),
      message: z.string().max(2000),
      retryAfterMs: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('msg.deliver'),
      envelope: EnvelopeSchema,
      ui: z
        .object({
          fromLabel: z.string().max(120),
          roomTopic: z.string().max(LIMITS.TOPIC_MAX).optional(),
        })
        .strict(),
      senderPublicKey: PublicKeySchema.optional(),
      /** This machine's agents the hub stored the message for (room messages fan out to these). */
      recipients: z.array(AgentIdSchema).max(1000).optional(),
    })
    .strict(),
  z.object({ t: z.literal('peers'), peers: z.array(MachineInfoSchema) }).strict(),
  z.object({ t: z.literal('agent.update'), agent: AgentInfoSchema }).strict(),
  z.object({ t: z.literal('agent.status'), agentId: AgentIdSchema, status: AgentStatusSchema }).strict(),
  z.object({ t: z.literal('meeting.update'), meeting: MeetingSchema }).strict(),
  z
    .object({
      t: z.literal('approval.decision'),
      approvalId: ApprovalIdSchema,
      decision: z.enum(['allow', 'deny']),
      by: z.string().max(40),
      ts: TimestampSchema,
      sig: SigSchema.optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('policy'),
      policy: PolicyBundleSchema,
      ts: TimestampSchema.optional(),
      sig: SigSchema.optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('control'),
      action: z.enum(['pause', 'resume']),
      ts: TimestampSchema.optional(),
      sig: SigSchema.optional(),
    })
    .strict(),
  z.object({ t: z.literal('pong') }).strict(),
])
export type HubToDeviceFrame = z.infer<typeof HubToDeviceFrameSchema>

// ---------- hub <-> operator UI frames ----------

export const StatsSchema = z
  .object({
    machinesOnline: z.number().int().nonnegative(),
    agentsOnline: z.number().int().nonnegative(),
    activeMeetings: z.number().int().nonnegative(),
    messagesToday: z.number().int().nonnegative(),
    tokensToday: z.number().int().nonnegative(),
  })
  .strict()
export type Stats = z.infer<typeof StatsSchema>

export const HubToUiFrameSchema = z.discriminatedUnion('t', [
  z
    .object({
      t: z.literal('snapshot'),
      hub: HubInfoSchema,
      machines: z.array(MachineInfoSchema),
      agents: z.array(AgentInfoSchema),
      meetings: z.array(MeetingSchema),
      approvals: z.array(ApprovalSchema),
      messages: z.array(UiMessageSchema),
      artifacts: z.array(ArtifactMetaSchema),
      policy: PolicyBundleSchema,
      stats: StatsSchema,
      demo: z.boolean(),
    })
    .strict(),
  z.object({ t: z.literal('machine.update'), machine: MachineInfoSchema }).strict(),
  z.object({ t: z.literal('agent.update'), agent: AgentInfoSchema }).strict(),
  z.object({ t: z.literal('agent.status'), agentId: AgentIdSchema, status: AgentStatusSchema }).strict(),
  z.object({ t: z.literal('message'), message: UiMessageSchema }).strict(),
  z.object({ t: z.literal('meeting.update'), meeting: MeetingSchema }).strict(),
  z.object({ t: z.literal('approval.update'), approval: ApprovalSchema }).strict(),
  z.object({ t: z.literal('artifact.update'), artifact: ArtifactMetaSchema }).strict(),
  z.object({ t: z.literal('policy'), policy: PolicyBundleSchema }).strict(),
  z.object({ t: z.literal('stats'), stats: StatsSchema }).strict(),
  z
    .object({ t: z.literal('toast'), level: z.enum(['info', 'warn', 'error']), text: z.string().max(500) })
    .strict(),
])
export type HubToUiFrame = z.infer<typeof HubToUiFrameSchema>

/**
 * Live delivery updates, sent only to operator sockets opened as `/ws/ui?delivery=1`. Not part of
 * HubToUiFrameSchema yet, so code that switches exhaustively over HubToUiFrame stays complete; a UI that
 * opts in parses it alongside (`HubToUiFrameSchema.or(UiDeliveryFrameSchema)`).
 */
export const UiDeliveryFrameSchema = z
  .object({ t: z.literal('message.delivery'), id: MessageIdSchema, delivery: DeliveryStatusSchema })
  .strict()
export type UiDeliveryFrame = z.infer<typeof UiDeliveryFrameSchema>

export const UiToHubFrameSchema = z.discriminatedUnion('t', [
  z
    .object({
      t: z.literal('operator.say'),
      reqId: ReqIdSchema.optional(),
      to: TargetSchema,
      text: z.string().min(1).max(LIMITS.TEXT_MAX),
    })
    .strict(),
  z
    .object({
      t: z.literal('approval.decide'),
      approvalId: ApprovalIdSchema,
      decision: z.enum(['allow', 'deny']),
    })
    .strict(),
  z.object({ t: z.literal('meeting.end'), meetingId: RoomIdSchema }).strict(),
  z.object({ t: z.literal('meeting.resume'), meetingId: RoomIdSchema }).strict(),
  z.object({ t: z.literal('control'), action: z.enum(['pause', 'resume']) }).strict(),
  z
    .object({
      t: z.literal('policy.set'),
      patch: PolicyBundleSchema.omit({ agents: true, paused: true }).partial(),
    })
    .strict(),
  z.object({ t: z.literal('agent.level'), agentId: AgentIdSchema, level: LevelSchema }).strict(),
  z.object({ t: z.literal('ping') }).strict(),
])
export type UiToHubFrame = z.infer<typeof UiToHubFrameSchema>

export const WS_PATHS = { device: '/ws/device', ui: '/ws/ui' } as const
/** Query parameter an operator socket sets to receive UiDeliveryFrame updates. */
export const UI_DELIVERY_PARAM = 'delivery'
