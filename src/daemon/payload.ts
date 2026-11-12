// Hook payloads reach the daemon in two shapes: the raw stdin JSON of a command hook, and the `input`
// object of an mcp_tool hook, where Claude Code substitutes `${field}` placeholders. Verified on 2.1.316:
// a missing field becomes "", objects and arrays (tool_input, tool_calls, background_tasks, effort,
// mcp_server) become JSON strings, numbers become strings and booleans become 'true'/'false'.
// normalizeHookPayload() folds both shapes into one typed view.

export interface HookInput {
  event: string
  sessionId?: string
  promptId?: string
  permissionMode?: string
  cwd?: string
  toolName?: string
  toolUseId?: string
  /** Always an object; {} when the hook did not carry one. */
  toolInput: Record<string, unknown>
  prompt?: string
  source?: string
  reason?: string
  stopHookActive: boolean
  lastAssistantMessage?: string
  backgroundTasks: unknown[]
  /** Set when the hook fired inside a subagent. */
  subagentId?: string
  subagentType?: string
  error?: string
  model?: string
  cursorVersion?: string
}

/** Fields a plugin may flatten into the mcp_tool input instead of passing `${tool_input}` whole. */
const FLATTENED_TOOL_FIELDS = [
  'command',
  'file_path',
  'path',
  'notebook_path',
  'url',
  'pattern',
  'query',
  'description',
  'subagent_type',
] as const

/** A usable string: non-empty and not an unexpanded `${...}` placeholder. */
export function hookString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  if (value === '' || value === 'undefined' || value === 'null') return undefined
  if (/^\$\{[^}]*\}$/.test(value)) return undefined
  return value
}

export function hookBool(value: unknown): boolean {
  return value === true || value === 'true'
}

/** Objects may arrive as objects (command hooks) or as JSON strings (mcp_tool substitution). */
export function hookJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const s = value.trim()
  if (!(s.startsWith('{') || s.startsWith('['))) return undefined
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}

function hookObject(value: unknown): Record<string, unknown> | undefined {
  const v = hookJson(value)
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function hookArray(value: unknown): unknown[] {
  const v = hookJson(value)
  return Array.isArray(v) ? v : []
}

export function normalizeHookPayload(event: string, payload: Record<string, unknown>): HookInput {
  const p = payload
  const toolInput: Record<string, unknown> = { ...(hookObject(p.tool_input) ?? {}) }
  for (const key of FLATTENED_TOOL_FIELDS) {
    const v = hookString(p[key])
    if (v !== undefined && toolInput[key] === undefined) toolInput[key] = v
  }
  const input: HookInput = {
    event: hookString(p.event) ?? hookString(p.hook_event_name) ?? event,
    toolInput,
    stopHookActive: hookBool(p.stop_hook_active),
    backgroundTasks: hookArray(p.background_tasks),
  }
  const set = <K extends keyof HookInput>(key: K, value: HookInput[K] | undefined) => {
    if (value !== undefined) input[key] = value
  }
  set('sessionId', hookString(p.session_id))
  // Codex keys its turns with turn_id; it plays the part of Claude Code's prompt_id.
  set('promptId', hookString(p.prompt_id) ?? hookString(p.turn_id))
  set('permissionMode', hookString(p.permission_mode))
  set('cwd', hookString(p.cwd))
  set('toolName', hookString(p.tool_name))
  set('toolUseId', hookString(p.tool_use_id))
  set('prompt', hookString(p.prompt))
  set('source', hookString(p.source))
  set('reason', hookString(p.reason))
  set('lastAssistantMessage', hookString(p.last_assistant_message))
  set('subagentId', hookString(p.agent_id))
  set('subagentType', hookString(p.agent_type))
  set('error', hookString(p.error))
  set('model', hookString(p.model))
  set('cursorVersion', hookString(p.cursor_version))
  return input
}
