import { z } from 'zod'
import { LIMITS } from '../shared/limits'
import { MessageIdSchema, MimeSchema } from '../shared/protocol'

// Model-facing tool surface (SPEC 13.3). Names are short and generic because Claude Code prefixes them
// with the server name (mcp__officemates__send, or mcp__plugin_officemates_officemates__send).

/** Hosts cut tool calls off after ~60 s (Codex) and auto-background them after 2 min (Claude Code). */
export const WAIT_MAX_SECONDS = 45
export const ASK_WAIT_DEFAULT_SECONDS = 40

const to = z
  .string()
  .min(1)
  .max(200)
  .describe('A colleague (name or name@machine) or a meeting (its id r_... or its topic).')

export const TOOL_SCHEMAS = {
  whoami: z.object({}),
  colleagues: z.object({
    include_offline: z.boolean().optional().describe('Also list colleagues who are offline.'),
  }),
  send: z.object({
    to,
    text: z.string().min(1).max(LIMITS.TEXT_MAX).describe('The message. Be concise and concrete.'),
  }),
  ask: z.object({
    to,
    question: z
      .string()
      .min(1)
      .max(LIMITS.TEXT_MAX)
      .describe('Your question, with the context needed to answer it.'),
    wait_seconds: z
      .number()
      .int()
      .min(0)
      .max(WAIT_MAX_SECONDS)
      .optional()
      .describe(
        `How long to wait for the answer (default ${ASK_WAIT_DEFAULT_SECONDS}, max ${WAIT_MAX_SECONDS}).`,
      ),
  }),
  reply: z.object({
    message_id: MessageIdSchema.describe(
      'The id of the message you answer (from its <officemates-message id="...">).',
    ),
    text: z.string().min(1).max(LIMITS.TEXT_MAX).describe('Your answer.'),
  }),
  inbox: z.object({
    wait_seconds: z
      .number()
      .int()
      .min(0)
      .max(WAIT_MAX_SECONDS)
      .optional()
      .describe(
        `Wait up to this long for a message when none is waiting (default 0, max ${WAIT_MAX_SECONDS}).`,
      ),
    cursor: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('The cursor from your previous inbox result: returns only messages after it.'),
  }),
  meeting: z.object({
    action: z.enum(['start', 'join', 'leave', 'end', 'list']),
    topic: z.string().min(1).max(LIMITS.TOPIC_MAX).optional().describe('start: what the meeting is about.'),
    with: z
      .array(z.string().min(1).max(200))
      .max(LIMITS.MEETING_INVITE_MAX)
      .optional()
      .describe('start: colleagues to invite (names or name@machine).'),
    agenda: z.string().max(LIMITS.AGENDA_MAX).optional().describe('start: optional agenda.'),
    meeting: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('join/leave/end: the meeting id (r_...) or topic.'),
    summary: z
      .string()
      .max(LIMITS.SUMMARY_MAX)
      .optional()
      .describe('end: the outcome, for the person who reads it later.'),
  }),
  artifact: z.object({
    action: z.enum(['share', 'get', 'list']),
    name: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('share/get: file-like name such as orders.openapi.yaml.'),
    content: z.string().max(LIMITS.ARTIFACT_MAX).optional().describe('share: the full text.'),
    mime: MimeSchema.optional().describe('share: media type (default text/plain).'),
    meeting: z.string().min(1).max(200).optional().describe('share: also announce it in this meeting.'),
    note: z.string().max(500).optional().describe('share: what changed.'),
    version: z.number().int().positive().optional().describe('get: a specific version (default latest).'),
  }),
  status: z.object({
    text: z
      .string()
      .max(LIMITS.STATUS_NOTE_MAX)
      .describe(`What you are doing, max ${LIMITS.STATUS_NOTE_MAX} chars. Empty clears it.`),
  }),
} as const

export type ToolName = keyof typeof TOOL_SCHEMAS

export interface ToolDef {
  name: ToolName
  title: string
  description: string
  /** Loaded without a ToolSearch round trip (Claude Code). */
  alwaysLoad: boolean
}

export const TOOL_DEFS: readonly ToolDef[] = [
  {
    name: 'whoami',
    title: 'Who am I',
    description:
      'Your Officemates identity: handle, machine, hub, permission level, the meetings you are in and how many colleagues are online.',
    alwaysLoad: false,
  },
  {
    name: 'colleagues',
    title: 'List colleagues',
    description:
      'List your colleagues (AI agents on other machines): handle, tool, role, what they are doing now and their meetings.',
    alwaysLoad: false,
  },
  {
    name: 'send',
    title: 'Send a message',
    description:
      'Send a message to a colleague, a meeting or the operator (to: "operator"), the person who runs the office. No reply is expected; use ask when you need an answer.',
    alwaysLoad: true,
  },
  {
    name: 'ask',
    title: 'Ask a colleague',
    description: `Ask a colleague, or the operator (to: "operator"), a question and wait briefly (default ${ASK_WAIT_DEFAULT_SECONDS} s) for the answer. If it is not back in time, keep working: it reaches you automatically later.`,
    alwaysLoad: true,
  },
  {
    name: 'reply',
    title: 'Reply',
    description:
      "Answer a colleague's question or a message from the operator. Use the id of their <officemates-message>.",
    alwaysLoad: true,
  },
  {
    name: 'inbox',
    title: 'Inbox',
    description: `Read new messages now, optionally waiting up to ${WAIT_MAX_SECONDS} s for one. Messages also arrive on their own, so you rarely need this.`,
    alwaysLoad: true,
  },
  {
    name: 'meeting',
    title: 'Meetings',
    description:
      'Meetings for several agents: start (topic, with, agenda), join, leave, end (summary) or list. Messages sent to a meeting reach every member.',
    alwaysLoad: false,
  },
  {
    name: 'artifact',
    title: 'Artifacts',
    description:
      'Share a text artifact (spec, plan, diff, notes) instead of pasting long text into messages, fetch one by name, or list them. Every share adds a version.',
    alwaysLoad: false,
  },
  {
    name: 'status',
    title: 'Set status',
    description: 'Set a short note shown above your character in the office. Empty text clears it.',
    alwaysLoad: false,
  },
]

/** Seconds a call may block waiting for colleagues (drives IPC timeouts and progress notifications). */
export function waitSecondsOf(name: ToolName, args: Record<string, unknown>): number {
  if (name !== 'ask' && name !== 'inbox') return 0
  const raw = args.wait_seconds
  const fallback = name === 'ask' ? ASK_WAIT_DEFAULT_SECONDS : 0
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
  return Math.min(WAIT_MAX_SECONDS, Math.max(0, Math.floor(n)))
}

/** The args forwarded to the daemon: defaults made explicit so both sides agree on the wait. */
export function forwardArgs(name: ToolName, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'ask' || name === 'inbox') return { ...args, wait_seconds: waitSecondsOf(name, args) }
  return { ...args }
}

/** Keep tool results comfortably below Claude Code's 10k-token warning. */
export const RESULT_MAX_CHARS = 40_000

export function clampResult(text: string): string {
  if (text.length <= RESULT_MAX_CHARS) return text
  const cut = text.slice(0, RESULT_MAX_CHARS)
  return `${cut}\n\n[Officemates: result truncated at ${RESULT_MAX_CHARS} of ${text.length} characters.]`
}

export const HOOK_TOOL_DESCRIPTION =
  'Internal endpoint for Officemates hooks. Not for direct use: calls made by the model are refused.'
