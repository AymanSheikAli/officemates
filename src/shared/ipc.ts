import { z } from 'zod'
import { AgentIdSchema, VendorSchema } from './protocol'

/** NDJSON request over the daemon's Unix socket. */
export const IpcRequestSchema = z
  .object({
    id: z.number().int().nonnegative(),
    method: z.string().min(1).max(64),
    params: z.unknown(),
  })
  .strict()
export type IpcRequest = z.infer<typeof IpcRequestSchema>

export type IpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string } }

export const IPC_METHODS = [
  'hello',
  'agent.register',
  'agent.unregister',
  'tool',
  'hook',
  'resident.wait',
  'status',
  'shutdown',
] as const
export type IpcMethod = (typeof IPC_METHODS)[number]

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
    pid: z.number().int(),
    ppid: z.number().int(),
    clientName: z.string().max(100).optional(),
    clientVersion: z.string().max(40).optional(),
    nameHint: z.string().max(100).optional(),
    roleHint: z.string().max(200).optional(),
    agentId: AgentIdSchema.optional(),
  })
  .strict()
export type AgentRegisterParams = z.infer<typeof AgentRegisterParamsSchema>
export interface AgentRegisterResult {
  agentId: string
  name: string
  handle: string
  machine: string
  intro: string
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

export const HookParamsSchema = z
  .object({
    vendor: VendorSchema,
    event: z.string().min(1).max(64),
    payload: z.record(z.string(), z.unknown()),
    pid: z.number().int(),
    ppid: z.number().int(),
    env: z.object({ OFFICEMATES_AGENT_ID: z.string().max(40).optional() }).strict().default({}),
  })
  .strict()
export type HookParams = z.infer<typeof HookParamsSchema>
export interface HookResult {
  /** Exact text the hook process prints to stdout (usually a JSON object), if any. */
  stdout?: string
  exitCode: 0 | 2
  stderr?: string
}

export const ResidentWaitParamsSchema = z
  .object({
    agentId: AgentIdSchema,
    timeoutMs: z.number().int().min(0).max(3_600_000),
  })
  .strict()
