import { z } from 'zod'

// The frames a hub sends to a machine, exactly as Officemates 0.1.0 parsed them. Machines on 0.1 stay in
// offices whose hub was updated, and their schemas are strict: one unknown field and the frame is refused.
// Frozen on purpose. Do not update it with the protocol.

const TimestampSchema = z.number().int().nonnegative()
const SigSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/)
const DeviceIdSchema = z.string().regex(/^d_[0-9a-hjkmnp-tv-z]{16}$/)
const PublicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const HubInfoSchema = z
  .object({
    id: z.string().max(40),
    name: z.string().max(100),
    publicKey: PublicKeySchema,
    version: z.string().max(40),
  })
  .strict()
const NameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/)
const MachineInfoSchema = z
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
const AgentIdSchema = z.string().regex(/^a_[0-9a-hjkmnp-tv-z]{16}$/)
const VendorSchema = z.enum(['claude-code', 'codex', 'gemini', 'opencode', 'cursor', 'other'])
const AgentModeSchema = z.enum(['interactive', 'resident'])
const AgentFieldsSchema = z
  .object({
    agentId: AgentIdSchema,
    name: NameSchema,
    role: z.string().max(200).optional(),
    vendor: VendorSchema,
    mode: AgentModeSchema,
    cwd: z.string().max(1024).optional(),
    project: z.string().max(200).optional(),
    model: z.string().max(100).optional(),
    capabilities: z.object({ tools: z.boolean() }).strict(),
  })
  .strict()
const ActivitySchema = z
  .object({
    kind: z.enum(['bash', 'edit', 'read', 'search', 'web', 'think', 'tool', 'message']),
    label: z.string().max(80),
  })
  .strict()
const AgentStatusSchema = z
  .object({
    state: z.enum(['idle', 'working', 'waiting', 'offline']),
    activity: ActivitySchema.optional(),
    note: z.string().max(80).optional(),
    since: TimestampSchema,
  })
  .strict()
const LevelSchema = z.enum(['observe', 'collaborate', 'trusted'])
const AgentUsageSchema = z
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
const AgentInfoSchema = AgentFieldsSchema.extend({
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
const RoomIdSchema = z.string().regex(/^r_[0-9a-hjkmnp-tv-z]{26}$/)
const OperatorIdSchema = z.string().regex(/^o_[0-9a-hjkmnp-tv-z]{16}$/)
const PrincipalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), agentId: AgentIdSchema, deviceId: DeviceIdSchema }).strict(),
  z.object({ kind: z.literal('operator'), operatorId: OperatorIdSchema }).strict(),
  z.object({ kind: z.literal('system') }).strict(),
])
const MeetingMemberSchema = z
  .object({
    kind: z.enum(['agent', 'operator']),
    id: z.string().max(40),
    joinedAt: TimestampSchema,
    leftAt: TimestampSchema.optional(),
  })
  .strict()
const MeetingEndReasonSchema = z.enum(['ended', 'max-turns', 'max-duration', 'idle', 'loop', 'operator'])
const MeetingSchema = z
  .object({
    meetingId: RoomIdSchema,
    topic: z.string().max(120),
    agenda: z.string().max(2_000).optional(),
    createdBy: PrincipalSchema,
    createdAt: TimestampSchema,
    status: z.enum(['active', 'paused', 'ended']),
    members: z.array(MeetingMemberSchema).max(100),
    turns: z.number().int().nonnegative(),
    maxTurns: z.number().int().positive(),
    deadline: TimestampSchema,
    lastMessageAt: TimestampSchema,
    summary: z.string().max(8_000).optional(),
    endedAt: TimestampSchema.optional(),
    endReason: MeetingEndReasonSchema.optional(),
  })
  .strict()
const PolicyBundleSchema = z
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
const ReqIdSchema = z.string().min(1).max(64)
const MessageIdSchema = z.string().regex(/^m_[0-9a-hjkmnp-tv-z]{26}$/)
const TargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), agentId: AgentIdSchema }).strict(),
  z.object({ kind: z.literal('room'), roomId: RoomIdSchema }).strict(),
])
const MessageTypeSchema = z.enum(['chat', 'ask', 'answer', 'artifact', 'system'])
const ArtifactNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
const MimeSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/)
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)
const ArtifactRefSchema = z
  .object({
    name: ArtifactNameSchema,
    version: z.number().int().positive(),
    mime: MimeSchema,
    size: z.number().int().nonnegative().max(1_048_576),
    sha256: Sha256HexSchema,
  })
  .strict()
const RedactionsSchema = z
  .object({
    count: z.number().int().nonnegative(),
    kinds: z.array(z.string().max(40)).max(50),
  })
  .strict()
const EnvelopeSchema = z
  .object({
    v: z.literal(1),
    id: MessageIdSchema,
    ts: TimestampSchema,
    from: PrincipalSchema,
    to: TargetSchema,
    type: MessageTypeSchema,
    replyTo: MessageIdSchema.optional(),
    text: z.string().max(16_384),
    artifact: ArtifactRefSchema.optional(),
    redactions: RedactionsSchema.optional(),
    sig: SigSchema,
  })
  .strict()
const ApprovalIdSchema = z.string().regex(/^p_[0-9a-hjkmnp-tv-z]{26}$/)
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
          roomTopic: z.string().max(120).optional(),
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
