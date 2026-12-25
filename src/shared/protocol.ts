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

/**
 * The team chat: the one room where the operator and the agents talk. The id is the same on every hub, so a
 * machine can write to the operator without being told where. A message from the operator goes to the agents
 * they picked; a message from an agent goes to the operator and to nobody else.
 */
export const TEAM_ROOM_ID = 'r_0000000000000000000000team'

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

/**
 * Safety settings a machine enforces on itself (~/.officemates/config.json). The daemon reports them so the
 * office can show them; the hub cannot change them and the machine never takes them from the hub.
 */
export const LocalPolicySchema = z
  .object({
    /** Highest level any agent on this machine may get. */
    maxLevel: LevelSchema,
    /** Highest trust this machine gives operator messages ('peer': treated like a colleague's message). */
    operatorTrust: z.enum(['user', 'peer']),
    /** 'on': the office may allow or deny this machine's risky actions. 'off': only the machine itself can. */
    remoteApprovals: z.enum(['on', 'off']),
  })
  .strict()
export type LocalPolicy = z.infer<typeof LocalPolicySchema>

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
    /**
     * As last reported by the machine. Operators only: the other machines are not told how much this one
     * allows, and machines on 0.1 refuse a frame with a field they do not know.
     */
    localPolicy: LocalPolicySchema.optional(),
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

/**
 * One field of the tool input, decoded (real line breaks, no JSON escaping) so an approval card can show
 * exactly what will run. `length` is the original length; `truncated`/`redacted` say the value shown is
 * not the whole truth, and then the card must not offer Allow.
 */
export const ApprovalFieldSchema = z
  .object({
    name: z.string().max(60),
    value: z.string().max(LIMITS.APPROVAL_FIELD_MAX),
    length: z.number().int().nonnegative(),
    truncated: z.boolean(),
    redacted: z.boolean(),
  })
  .strict()
export type ApprovalField = z.infer<typeof ApprovalFieldSchema>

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
    /** The tool input field by field, decoded. Newer daemons send it; cards prefer it over `detail`. */
    fields: z.array(ApprovalFieldSchema).max(LIMITS.APPROVAL_FIELDS_MAX).optional(),
    /**
     * False when a field was cut or redacted, or left out: the operator cannot see it all. True without any
     * fields: the tool takes no input.
     */
    complete: z.boolean().optional(),
    /**
     * sha256 of the canonical JSON of the tool input: ties a decision in the audit log to the exact call. Sent
     * only when the request is complete, because it would help to guess a part that was redacted.
     */
    inputSha256: Sha256HexSchema.optional(),
    /** Who sent the colleague message that led to this request, as the machine labels them. */
    triggeredByLabel: z.string().max(200).optional(),
    /** The agent asks in its own window as well, and whoever answers first decides. */
    inWindow: z.boolean().optional(),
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
  // The office leaves this to each machine: 'user' counts only where the machine's own policy.operatorTrust
  // says 'user' too, and that is 'peer' until its owner changes it. The hub tells machines on 0.1, which have
  // no setting of their own, 'peer' whatever this says.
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
    /** Some recipient left it unacknowledged for more than 5 minutes (the operator got a toast), or it was given up. */
    stalled: z.boolean().optional(),
  })
  .strict()
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>

/** One agent a message went to, and how far it got with that agent. */
export const MessageRecipientSchema = z
  .object({
    agentId: AgentIdSchema,
    state: DeliveryStateSchema,
    stalled: z.boolean().optional(),
  })
  .strict()
export type MessageRecipient = z.infer<typeof MessageRecipientSchema>

/** Agents one team chat message can go to, and the most recipients a browser is told about. */
export const RECIPIENTS_MAX = 100

export const UiMessageSchema = EnvelopeSchema.extend({
  fromLabel: z.string().max(120),
  toLabel: z.string().max(200),
  roomTopic: z.string().max(LIMITS.TOPIC_MAX).optional(),
  /** On system notices addressed to an agent: the room the notice is about (a meeting, or a DM pair). */
  roomId: RoomIdSchema.optional(),
  /** Absent when no agent receives the message. */
  delivery: DeliveryStatusSchema.optional(),
  /** On the operator's messages: every agent it went to. */
  recipients: z.array(MessageRecipientSchema).max(RECIPIENTS_MAX).optional(),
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

/** Far more than one machine can have open: 64 agents that each ask a few things at once. */
export const APPROVALS_WAITING_MAX = 1000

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
      /** The machine's own safety settings, for display in the office (not covered by sig). */
      localPolicy: LocalPolicySchema.optional(),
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
  /**
   * After each connect, to hubs on CHAT_VERSION or newer: every approval that still waits on this machine. The
   * hub ends all others, and repeats the decisions the machine missed.
   */
  z
    .object({ t: z.literal('approval.waiting'), ids: z.array(ApprovalIdSchema).max(APPROVALS_WAITING_MAX) })
    .strict(),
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
          /**
           * Team chat: everyone the operator wrote to, when that is more than one agent ("api@db, web@mac").
           * Sent only to machines on CHAT_VERSION or newer: older ones refuse unknown fields.
           */
          toLabel: z.string().max(400).optional(),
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

/**
 * An app connected straight to the hub's /mcp endpoint with a token: no daemon and no hooks on its side, so
 * nothing can wake it or gate its actions. It shows up in the office as an agent.
 */
export const LinkInfoSchema = z
  .object({
    linkId: z.string().regex(ID_PATTERNS.link),
    agentId: AgentIdSchema,
    name: NameSchema,
    /** Off (the default): it only talks with the operator. On: it also exchanges messages with other agents. */
    peerTalk: z.boolean(),
    createdAt: TimestampSchema,
    /** Absent until the token is used for the first time. */
    lastUsedAt: TimestampSchema.optional(),
    /** The app as it named itself, for example "cursor 1.9". */
    client: z.string().max(100).optional(),
  })
  .strict()
export type LinkInfo = z.infer<typeof LinkInfoSchema>

/** The `platform` of the hub's own machine record that carries the linked apps. */
export const LINK_PLATFORM = 'mcp'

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
      links: z.array(LinkInfoSchema),
      policy: PolicyBundleSchema,
      stats: StatsSchema,
      demo: z.boolean(),
    })
    .strict(),
  z.object({ t: z.literal('machine.update'), machine: MachineInfoSchema }).strict(),
  z.object({ t: z.literal('agent.update'), agent: AgentInfoSchema }).strict(),
  z.object({ t: z.literal('agent.status'), agentId: AgentIdSchema, status: AgentStatusSchema }).strict(),
  /** The agent was forgotten: by its machine, by the operator or by housekeeping. */
  z.object({ t: z.literal('agent.removed'), agentId: AgentIdSchema }).strict(),
  z.object({ t: z.literal('links'), links: z.array(LinkInfoSchema) }).strict(),
  z.object({ t: z.literal('message'), message: UiMessageSchema }).strict(),
  z
    .object({
      t: z.literal('message.delivery'),
      id: MessageIdSchema,
      delivery: DeliveryStatusSchema,
      recipients: z.array(MessageRecipientSchema).max(RECIPIENTS_MAX).optional(),
    })
    .strict(),
  z.object({ t: z.literal('meeting.update'), meeting: MeetingSchema }).strict(),
  z.object({ t: z.literal('approval.update'), approval: ApprovalSchema }).strict(),
  z.object({ t: z.literal('artifact.update'), artifact: ArtifactMetaSchema }).strict(),
  z.object({ t: z.literal('policy'), policy: PolicyBundleSchema }).strict(),
  z.object({ t: z.literal('stats'), stats: StatsSchema }).strict(),
  z
    .object({ t: z.literal('toast'), level: z.enum(['info', 'warn', 'error']), text: z.string().max(500) })
    .strict(),
  /** Answers a frame that carried a reqId, after everything it caused. Its error comes here, not as a toast. */
  z
    .object({
      t: z.literal('result'),
      reqId: ReqIdSchema,
      ok: z.boolean(),
      /** The message or the meeting the request created. */
      id: z.string().max(40).optional(),
      /** Set when it failed, in words an operator can read. */
      error: z.string().max(500).optional(),
    })
    .strict(),
])
export type HubToUiFrame = z.infer<typeof HubToUiFrameSchema>

export const UiToHubFrameSchema = z.discriminatedUnion('t', [
  z
    .object({
      t: z.literal('operator.say'),
      reqId: ReqIdSchema.optional(),
      to: TargetSchema,
      /** Team chat: the agents that get the message. Required there, refused anywhere else. */
      recipients: z.array(AgentIdSchema).min(1).max(RECIPIENTS_MAX).optional(),
      replyTo: MessageIdSchema.optional(),
      text: z.string().min(1).max(LIMITS.TEXT_MAX),
    })
    .strict(),
  z
    .object({
      t: z.literal('meeting.start'),
      reqId: ReqIdSchema.optional(),
      topic: lineText(LIMITS.TOPIC_MAX, 1),
      agenda: multilineText(LIMITS.AGENDA_MAX).optional(),
      invite: z.array(AgentIdSchema).min(1).max(LIMITS.MEETING_INVITE_MAX),
    })
    .strict(),
  /** The name decides how the agent is tagged. The machine keeps it for later sessions of the project. */
  z
    .object({
      t: z.literal('agent.rename'),
      reqId: ReqIdSchema.optional(),
      agentId: AgentIdSchema,
      name: NameSchema,
    })
    .strict(),
  /** Takes an offline agent off the list. It comes back when a session of it starts again. */
  z.object({ t: z.literal('agent.forget'), reqId: ReqIdSchema.optional(), agentId: AgentIdSchema }).strict(),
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
/** Header with the page key, which a signed-in page sends next to the session cookie (operator-auth.ts). */
export const PAGE_KEY_HEADER = 'x-officemates-page'
/** What the header says before there is a key. A page from before 0.2 has no such header at all. */
export const NO_PAGE_KEY = 'none'
/** Subprotocol of /ws/ui. The page key is a second entry next to it: a page cannot set headers there. */
export const UI_PROTOCOL = 'officemates-ui'
/** Where an MCP app connects with a link token (`Authorization: Bearer ...`). */
export const MCP_PATH = '/mcp'

// ---------- message history (GET /api/messages) ----------

/**
 * One chat as the browser shows it. `team`: everything between the operator and the agents. `agent`: the part
 * of it with one agent. `talk`: what agents say to each other outside meetings. `meeting`: one meeting.
 */
export const HISTORY_VIEWS = ['team', 'agent', 'talk', 'meeting'] as const
export type HistoryView = (typeof HISTORY_VIEWS)[number]

export const HistoryPageSchema = z
  .object({
    /** Oldest first. */
    messages: z.array(UiMessageSchema),
    /** Older ones exist: ask again with `before` set to the first id. */
    more: z.boolean(),
  })
  .strict()
export type HistoryPage = z.infer<typeof HistoryPageSchema>
