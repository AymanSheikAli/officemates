import { z } from 'zod'
import { ID_PATTERNS, NAME_PATTERN } from './ids'
import { DEFAULTS, LIMITS } from './limits'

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

export const AgentModeSchema = z.enum(['interactive', 'resident'])

export const AgentUpsertSchema = z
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
export type AgentUpsert = z.infer<typeof AgentUpsertSchema>

export const AgentInfoSchema = AgentUpsertSchema.extend({
  deviceId: DeviceIdSchema,
  handle: z.string().max(100),
  online: z.boolean(),
  status: AgentStatusSchema,
  seat: z.number().int().nonnegative(),
  level: LevelSchema,
  lastSeenAt: TimestampSchema,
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

export const ApprovalSchema = ApprovalRequestSchema.extend({
  deviceId: DeviceIdSchema,
  status: z.enum(['pending', 'allowed', 'denied', 'expired', 'cancelled']),
  createdAt: TimestampSchema,
  decidedAt: TimestampSchema.optional(),
  decidedBy: z.string().max(40).optional(),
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

export const UiMessageSchema = EnvelopeSchema.extend({
  fromLabel: z.string().max(120),
  toLabel: z.string().max(200),
  roomTopic: z.string().max(LIMITS.TOPIC_MAX).optional(),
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

export const UsageDeltaSchema = z
  .object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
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
      version: z.string().max(40),
      hostname: z.string().max(255),
      platform: z.string().max(40),
    })
    .strict(),
  z.object({ t: z.literal('agent.upsert'), ...withReq, agent: AgentUpsertSchema }).strict(),
  z.object({ t: z.literal('agent.remove'), ...withReq, agentId: AgentIdSchema }).strict(),
  z.object({ t: z.literal('agent.status'), agentId: AgentIdSchema, status: AgentStatusSchema }).strict(),
  z.object({ t: z.literal('msg.send'), ...withReq, envelope: EnvelopeSchema }).strict(),
  z.object({ t: z.literal('msg.ack'), ids: z.array(MessageIdSchema).max(LIMITS.ACK_BATCH_MAX) }).strict(),
  z
    .object({
      t: z.literal('meeting.start'),
      ...withReq,
      by: AgentIdSchema,
      topic: z.string().min(1).max(LIMITS.TOPIC_MAX),
      agenda: z.string().max(LIMITS.AGENDA_MAX).optional(),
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
      summary: z.string().max(LIMITS.SUMMARY_MAX).optional(),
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
      note: z.string().max(500).optional(),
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
