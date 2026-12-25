import { z } from 'zod'
import { AgentIdSchema, ApprovalIdSchema, type LocalPolicy, VendorSchema } from './protocol'

/** NDJSON request over the daemon's Unix socket. */
export const IpcRequestSchema = z
  .object({
    id: z.number().int().nonnegative(),
    method: z.string().min(1).max(64),
    params: z.unknown(),
  })
  .strict()

export type IpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string } }

export const HelloParamsSchema = z
  .object({
    client: z.enum(['mcp', 'hook', 'resident', 'cli', 'demo']),
    version: z.string().max(40),
  })
  .strict()
export type HelloParams = z.infer<typeof HelloParamsSchema>
export interface HelloResult {
  daemonVersion: string
  deviceId: string
  machine: string
  hubUrl: string
  connected: boolean
}

export const AgentRegisterParamsSchema = z
  .object({
    vendor: VendorSchema,
    cwd: z.string().max(4096),
    /** The MCP server's own pid and its parent (the agent runtime, e.g. the claude process). */
    pid: z.number().int(),
    ppid: z.number().int(),
    /** Agent runtime pid when known (claude: process.ppid of a directly spawned MCP server). */
    runtimePid: z.number().int().optional(),
    /** CLAUDE_CODE_SESSION_ID at spawn time. May go stale after /clear; hooks re-key it. */
    sessionId: z.string().max(100).optional(),
    /** CLAUDE_PROJECT_DIR at spawn time. */
    projectDir: z.string().max(4096).optional(),
    clientName: z.string().max(100).optional(),
    clientVersion: z.string().max(40).optional(),
    nameHint: z.string().max(100).optional(),
    roleHint: z.string().max(200).optional(),
    agentId: AgentIdSchema.optional(),
    /** The id this session had before its daemon restarted, to tell sessions in one folder apart. */
    previousAgentId: AgentIdSchema.optional(),
  })
  .strict()
export type AgentRegisterParams = z.infer<typeof AgentRegisterParamsSchema>
export interface AgentRegisterResult {
  agentId: string
  name: string
  handle: string
  machine: string
  intro: string
  /** The agent's own process as the daemon found it: not the npx or shell that may sit in between. */
  runtimePid?: number
}

export const AgentUnregisterParamsSchema = z.object({ agentId: AgentIdSchema }).strict()

export const ToolParamsSchema = z
  .object({
    agentId: AgentIdSchema,
    name: z.string().min(1).max(64),
    args: z.record(z.string(), z.unknown()),
  })
  .strict()
export type ToolParams = z.infer<typeof ToolParamsSchema>
export interface ToolResult {
  text: string
  isError?: boolean
}

export const HookEnvSchema = z
  .object({
    OFFICEMATES_AGENT_ID: z.string().max(40).optional(),
    /** What the person called this one session. The MCP server passes it as well, and either can come first. */
    OFFICEMATES_AGENT_NAME: z.string().max(100).optional(),
    OFFICEMATES_AGENT_ROLE: z.string().max(200).optional(),
    CLAUDE_PID: z.string().max(20).optional(),
    CLAUDE_CODE_SESSION_ID: z.string().max(100).optional(),
    CLAUDE_PROJECT_DIR: z.string().max(4096).optional(),
    /** `sdk-cli` in `claude -p` runs, `cli` interactively (with CLAUDE_CODE_SESSION_ATTENDED: print mode). */
    CLAUDE_CODE_ENTRYPOINT: z.string().max(40).optional(),
    CLAUDE_CODE_SESSION_ATTENDED: z.string().max(8).optional(),
    CURSOR_VERSION: z.string().max(40).optional(),
  })
  .strict()
export type HookEnv = z.infer<typeof HookEnvSchema>

export const HookParamsSchema = z
  .object({
    vendor: VendorSchema,
    event: z.string().min(1).max(64),
    /** Full stdin payload for command hooks; the substituted `input` object for mcp_tool hooks. */
    payload: z.record(z.string(), z.unknown()),
    /** How the hook reached us. mcp_tool hooks come through the session's own MCP server. */
    via: z.enum(['command', 'mcp_tool']).default('command'),
    /** Set by the MCP server for mcp_tool hooks (it already knows its agent). */
    agentId: AgentIdSchema.optional(),
    pid: z.number().int(),
    ppid: z.number().int(),
    env: HookEnvSchema.default({}),
    /**
     * Set by the MCP server when its own cache knows colleagues started or steered this turn (prompt_id).
     * The daemon treats the turn as gated even if it has no record of it (e.g. after a restart).
     */
    peerTurn: z.boolean().optional(),
    /** A Stop the daemon was not there for, delivered once it is back: the hook itself was answered long ago. */
    late: z.literal(true).optional(),
  })
  .strict()
export type HookParams = z.infer<typeof HookParamsSchema>
export interface HookResult {
  /** Exact text the hook process prints to stdout (usually a JSON object), if any. */
  stdout?: string
  exitCode: 0 | 2
  stderr?: string
  /**
   * The turn this hook belongs to, when known. peerInfluenced turns are the ones the policy gate covers;
   * the MCP server caches them so a PreToolUse gate can fail closed if the daemon is unreachable.
   * `colleagueText`: the conversation holds text of colleagues, whoever started this turn.
   */
  turn?: { promptId: string; peerInfluenced: boolean; colleagueText?: boolean }
}

/**
 * The asyncRewake listener (a background command hook) long-polls here. It resolves when messages are
 * waiting for the session (exitCode 2 + stderr text wakes the idle session), or with exitCode 0 when the
 * listener should quietly end (superseded, session gone, time is up). A daemon that stops gives no such
 * answer: the connection closes or the call fails with `unavailable`, and the listener tries again.
 */
export const ListenParamsSchema = z
  .object({
    pid: z.number().int(),
    ppid: z.number().int(),
    env: HookEnvSchema.default({}),
    sessionId: z.string().max(100).optional(),
    timeoutMs: z
      .number()
      .int()
      .min(0)
      .max(24 * 3_600_000),
  })
  .strict()
export type ListenParams = z.infer<typeof ListenParamsSchema>

export const ResidentWaitParamsSchema = z
  .object({
    agentId: AgentIdSchema,
    timeoutMs: z.number().int().min(0).max(3_600_000),
  })
  .strict()

/**
 * A resident's risky action waiting for a decision (`officemates approvals`). Only CLI connections may
 * list or decide them.
 */
export interface LocalApprovalInfo {
  approvalId: string
  agentId: string
  /** name@machine, filled in by the daemon when it lists them. */
  agent?: string
  tool: string
  summary: string
  /** The tool input as the office card shows it (secrets hidden, cut at 4000 characters). */
  detail: string
  reasons: string[]
  triggeredBy?: string
  /** Who sent the message that led to the request, as this machine labels them. */
  triggeredByLabel?: string
  /** The exact tool input. Absent when the hook did not pass it, or when it is too large to list. */
  input?: Record<string, unknown>
  /** Length of the tool input as JSON, when known. */
  inputChars?: number
  createdAt: number
  expiresAt: number
  /** The office may decide it too (policy.remoteApprovals on). */
  office: boolean
}

export const ApprovalsListParamsSchema = z.object({}).strict()
export interface ApprovalsListResult {
  /** The machine-local settings the daemon enforces right now. */
  localPolicy: LocalPolicy
  approvals: LocalApprovalInfo[]
}

export const ApprovalsDecideParamsSchema = z
  .object({
    approvalId: ApprovalIdSchema,
    decision: z.enum(['allow', 'deny']),
    /** The deciding CLI's own pid: an allow from inside an agent that acts for colleagues is refused. */
    pid: z.number().int().positive(),
  })
  .strict()
export type ApprovalsDecideParams = z.infer<typeof ApprovalsDecideParamsSchema>
export interface ApprovalsDecideResult {
  decision: 'allow' | 'deny'
  approval: LocalApprovalInfo
}
