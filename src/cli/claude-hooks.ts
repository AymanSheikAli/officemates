// One source of truth for the Claude Code hook set. The plugin's hooks/hooks.json, the per-run settings of
// `officemates claude`, the resident settings and `officemates setup claude` are all built from here, so the
// daemon always receives the same payload fields whichever way Officemates was installed.

/** Hot-path events answered by our own MCP server's `_hook` tool (no process spawn, already correlated). */
export const MCP_TOOL_HOOK_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'PermissionRequest',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
] as const
export type McpToolHookEvent = (typeof MCP_TOOL_HOOK_EVENTS)[number]

/** mcp_tool hooks are skipped at SessionStart launch and fail at SessionEnd, so these spawn the hook client. */
export const COMMAND_HOOK_EVENTS = ['SessionStart', 'SessionEnd'] as const

export const MCP_SERVER_NAME = 'officemates'
export const PLUGIN_NAME = 'officemates'
/** How Claude Code names the plugin's MCP server in mcp_tool hooks. */
export const PLUGIN_MCP_SERVER = `plugin:${PLUGIN_NAME}:${MCP_SERVER_NAME}`
export const HOOK_TOOL = '_hook'
/** The idle listener's argument to the hook client. */
export const LISTEN_EVENT = 'listen'

/** Permission rule prefix for our tools when registered as `officemates` (mcp-config or `claude mcp add`). */
export const TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`
export const ALLOW_RULE = `${TOOL_PREFIX}*`
/** Hides the hook endpoint from the model; mcp_tool hooks still reach it (verified on 2.1.316). */
export const DENY_HOOK_RULE = `${TOOL_PREFIX}${HOOK_TOOL}`

const TOOL_EVENTS = new Set<string>(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest'])

/** Seconds. Approvals for resident agents hold PreToolUse/PermissionRequest for up to 5 minutes. */
const TIMEOUTS: Record<McpToolHookEvent | (typeof COMMAND_HOOK_EVENTS)[number], number> = {
  UserPromptSubmit: 30,
  PreToolUse: 600,
  PostToolUse: 30,
  PostToolUseFailure: 30,
  PostToolBatch: 30,
  PermissionRequest: 600,
  Stop: 300,
  StopFailure: 10,
  SubagentStart: 30,
  SubagentStop: 30,
  SessionStart: 30,
  // Claude Code gives SessionEnd hooks a shared 1.5 s budget; the client gives up after ~1.2 s.
  SessionEnd: 3,
}
/** The listener long-polls the daemon until a colleague's message arrives (default hook timeout is 600 s). */
export const LISTENER_TIMEOUT_SECONDS = 86_400

export interface CommandSpec {
  command: string
  args: string[]
}

export interface McpToolHandler {
  type: 'mcp_tool'
  server: string
  tool: string
  input: Record<string, string>
  timeout: number
}
export interface CommandHandler {
  type: 'command'
  command: string
  args: string[]
  timeout: number
  async?: boolean
  asyncRewake?: boolean
}
export type HookHandler = McpToolHandler | CommandHandler
export interface HookGroup {
  matcher?: string
  hooks: HookHandler[]
}
export type HooksConfig = Record<string, HookGroup[]>

export interface HookConfigOptions {
  /** 'officemates' for mcp-config and `claude mcp add` installs, PLUGIN_MCP_SERVER for the plugin. */
  mcpServer: string
  /** Exec-form command that runs the command-hook client for an event ('SessionStart', 'listen', ...). */
  hookCommand: (event: string) => CommandSpec
  /**
   * The asyncRewake Stop listener that wakes an idle interactive session when a message lands.
   * Residents are woken through stdin instead, so they leave it out.
   */
  listener: boolean
}

const v = (field: string) => `\${${field}}`

/**
 * The `input` of an mcp_tool hook. Keys mirror the command-hook stdin payload so the daemon parses both
 * the same way. Claude Code substitutes missing fields with "", objects with their JSON text, and
 * booleans with 'true'/'false'; the MCP server normalizes that back before forwarding.
 */
export function hookInput(event: McpToolHookEvent): Record<string, string> {
  const base: Record<string, string> = {
    hook_event_name: event,
    session_id: v('session_id'),
    prompt_id: v('prompt_id'),
    cwd: v('cwd'),
    permission_mode: v('permission_mode'),
    agent_id: v('agent_id'),
    agent_type: v('agent_type'),
  }
  switch (event) {
    case 'UserPromptSubmit':
      return { ...base, prompt: v('prompt') }
    case 'PreToolUse':
      return {
        ...base,
        tool_name: v('tool_name'),
        tool_use_id: v('tool_use_id'),
        tool_input: v('tool_input'),
      }
    case 'PostToolUse':
      return {
        ...base,
        tool_name: v('tool_name'),
        tool_use_id: v('tool_use_id'),
        duration_ms: v('duration_ms'),
      }
    case 'PostToolUseFailure':
      return {
        ...base,
        tool_name: v('tool_name'),
        tool_use_id: v('tool_use_id'),
        tool_input: v('tool_input'),
        error: v('error'),
        is_interrupt: v('is_interrupt'),
      }
    case 'PermissionRequest':
      return { ...base, tool_name: v('tool_name'), tool_input: v('tool_input') }
    case 'Stop':
      return {
        ...base,
        stop_hook_active: v('stop_hook_active'),
        background_tasks: v('background_tasks'),
        last_assistant_message: v('last_assistant_message'),
        transcript_path: v('transcript_path'),
      }
    case 'StopFailure':
      return { ...base, error: v('error'), error_details: v('error_details') }
    case 'SubagentStop':
      return {
        ...base,
        stop_hook_active: v('stop_hook_active'),
        last_assistant_message: v('last_assistant_message'),
      }
    case 'PostToolBatch':
    case 'SubagentStart':
      return base
  }
}

export function buildClaudeHooks(opts: HookConfigOptions): HooksConfig {
  const hooks: HooksConfig = {}
  const command = (event: string, extra: Partial<CommandHandler> = {}): CommandHandler => {
    const spec = opts.hookCommand(event)
    return { type: 'command', command: spec.command, args: spec.args, timeout: 30, ...extra }
  }
  hooks.SessionStart = [{ hooks: [command('SessionStart', { timeout: TIMEOUTS.SessionStart })] }]
  hooks.SessionEnd = [{ hooks: [command('SessionEnd', { timeout: TIMEOUTS.SessionEnd })] }]
  for (const event of MCP_TOOL_HOOK_EVENTS) {
    const handler: McpToolHandler = {
      type: 'mcp_tool',
      server: opts.mcpServer,
      tool: HOOK_TOOL,
      input: hookInput(event),
      timeout: TIMEOUTS[event],
    }
    const group: HookGroup = TOOL_EVENTS.has(event)
      ? { matcher: '*', hooks: [handler] }
      : { hooks: [handler] }
    if (event === 'Stop' && opts.listener) {
      // A separate handler (different args) so Claude Code does not collapse it with anything else.
      group.hooks.push(
        command(LISTEN_EVENT, { timeout: LISTENER_TIMEOUT_SECONDS, async: true, asyncRewake: true }),
      )
    }
    hooks[event] = [group]
  }
  return hooks
}

/** Marker test used by setup/uninstall: a handler Officemates owns. */
export function isOfficematesHandler(h: unknown, mcpServer: string = MCP_SERVER_NAME): boolean {
  if (typeof h !== 'object' || h === null) return false
  const r = h as Record<string, unknown>
  if (r.type === 'mcp_tool') return r.server === mcpServer && r.tool === HOOK_TOOL
  if (r.type === 'command') {
    const parts = [r.command, ...(Array.isArray(r.args) ? r.args : [])].filter((x) => typeof x === 'string')
    return parts.some(
      (p) => /officemates/i.test(p as string) && /(hook\.mjs|cli\.mjs|main\.ts)/.test(p as string),
    )
  }
  return false
}
