import { z } from 'zod'
import { LIMITS } from '../shared/limits'
import { MessageIdSchema } from '../shared/protocol'

// What the MCP tools accept, as the daemon checks it (the socket is a trust boundary), and the names older
// clients still call.

export const WAIT_MAX_SECONDS = 45

const waitSeconds = (dflt: number) =>
  z.coerce
    .number()
    .min(0)
    .max(600)
    .default(dflt)
    .transform((n) => Math.min(WAIT_MAX_SECONDS, Math.floor(n)))

export const TOOL_ARGS = {
  colleagues: z.object({
    // Not z.coerce.boolean(): that turns the string 'false' into true.
    include_offline: z
      .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
      .optional(),
  }),
  send: z.object({
    to: z.string().min(1).max(300),
    text: z
      .string()
      .min(1)
      .max(LIMITS.TEXT_MAX * 2),
  }),
  ask: z.object({
    to: z.string().min(1).max(300),
    question: z
      .string()
      .min(1)
      .max(LIMITS.TEXT_MAX * 2),
    wait_seconds: waitSeconds(40),
    _wait: z.string().max(100).optional(),
  }),
  reply: z.object({
    message_id: MessageIdSchema,
    text: z
      .string()
      .min(1)
      .max(LIMITS.TEXT_MAX * 2),
  }),
  inbox: z.object({
    wait_seconds: waitSeconds(0),
    cursor: z.coerce.number().int().min(0).optional(),
    _wait: z.string().max(100).optional(),
  }),
  meeting: z.object({
    action: z.enum(['start', 'join', 'leave', 'end', 'list']),
    topic: z
      .string()
      .max(LIMITS.TOPIC_MAX * 2)
      .optional(),
    with: z
      .union([z.array(z.string().max(300)).max(LIMITS.MEETING_INVITE_MAX), z.string().max(3000)])
      .optional(),
    agenda: z
      .string()
      .max(LIMITS.AGENDA_MAX * 2)
      .optional(),
    meeting: z.string().max(300).optional(),
    summary: z
      .string()
      .max(LIMITS.SUMMARY_MAX * 2)
      .optional(),
  }),
  artifact: z.object({
    action: z.enum(['share', 'get', 'list']),
    name: z.string().max(200).optional(),
    content: z
      .string()
      .max(LIMITS.ARTIFACT_MAX * 2)
      .optional(),
    mime: z.string().max(100).optional(),
    meeting: z.string().max(300).optional(),
    note: z.string().max(1000).optional(),
    version: z.coerce.number().int().positive().optional(),
  }),
  status: z.object({ text: z.string().max(1000).default('') }),
  cancel: z.object({ _wait: z.string().min(1).max(100) }),
} as const

export type ToolArgs<K extends keyof typeof TOOL_ARGS> = z.infer<(typeof TOOL_ARGS)[K]>

export const LEGACY_TOOLS: Record<
  string,
  { name: string; args?: (a: Record<string, unknown>) => Record<string, unknown> }
> = {
  list_agents: { name: 'colleagues' },
  set_status: { name: 'status' },
  start_meeting: { name: 'meeting', args: (a) => ({ ...a, action: 'start' }) },
  join_meeting: { name: 'meeting', args: (a) => ({ ...a, action: 'join' }) },
  leave_meeting: { name: 'meeting', args: (a) => ({ ...a, action: 'leave' }) },
  end_meeting: { name: 'meeting', args: (a) => ({ ...a, action: 'end' }) },
  share_artifact: { name: 'artifact', args: (a) => ({ ...a, action: 'share' }) },
  get_artifact: { name: 'artifact', args: (a) => ({ ...a, action: 'get' }) },
}

/**
 * Tools whose results never carry colleague-written text. Every other call must have passed a PreToolUse
 * hook first (see TurnTracker.admitTool): a session whose hooks do not run has no gate, so it must not be
 * handed colleague text it could act on.
 */
export const NO_GATE_NEEDED = new Set(['status', '_cancel'])
export const KNOWN_TOOLS = new Set([
  'whoami',
  'colleagues',
  'send',
  'ask',
  'reply',
  'inbox',
  'meeting',
  'artifact',
  'status',
  '_cancel',
])
