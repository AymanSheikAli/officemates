// One source of truth for the Claude Code hook set. The plugin's hooks/hooks.json, the per-run settings of
// `officemates claude`, the resident settings and `officemates setup claude` are all built from here, so the
// daemon always receives the same payload fields whichever way Officemates was installed.

import { GUARD_SCRIPT, GUARD_TAG } from '../hooks/gate-file'
import { LIMITS } from '../shared/limits'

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
/** The guard's argument to the hook client (see src/hooks/gate-file.ts). */
export const GUARD_EVENT = 'guard'
/**
 * Hooks after which a session may sit idle, or may be left idle without a further hook (Esc). Each starts a
 * listener; the daemon keeps the newest one of a session and ends the others.
 */
const LISTEN_ON = new Set<string>(['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure'])

/** Permission rule prefix for our tools when registered as `officemates` (mcp-config or `claude mcp add`). */
export const TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`
export const ALLOW_RULE = `${TOOL_PREFIX}*`
/** Hides the hook endpoint from the model; mcp_tool hooks still reach it (verified on 2.1.316). */
export const DENY_HOOK_RULE = `${TOOL_PREFIX}${HOOK_TOOL}`

const TOOL_EVENTS = new Set<string>(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest'])

/**
 * Seconds. Approvals of resident agents hold PreToolUse for up to 5 minutes. A PermissionRequest holds nothing:
 * Claude Code shows its own question meanwhile, and the hook brings the answer if the office has it first.
 */
const TIMEOUTS: Record<McpToolHookEvent | (typeof COMMAND_HOOK_EVENTS)[number], number> = {
  UserPromptSubmit: 30,
  PreToolUse: 600,
  PostToolUse: 30,
  PostToolUseFailure: 30,
  PostToolBatch: 30,
  PermissionRequest: LIMITS.WINDOW_APPROVAL_TTL_MS / 1000 + 60,
  Stop: 300,
  StopFailure: 10,
  SubagentStart: 30,
  SubagentStop: 30,
  SessionStart: 30,
  // Claude Code gives SessionEnd hooks a shared 1.5 s budget; the client gives up after ~1.2 s.
  SessionEnd: 3,
}
/** The listener long-polls the daemon until a message arrives: a session may sit at its prompt for a week. */
export const LISTENER_TIMEOUT_SECONDS = 604_800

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
   * The asyncRewake listeners that wake an idle interactive session when a message lands.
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
  const guard = (): CommandHandler => {
    const spec = opts.hookCommand(GUARD_EVENT)
    const args = ['-c', GUARD_SCRIPT, GUARD_TAG, spec.command, ...spec.args]
    return { type: 'command', command: '/bin/sh', args, timeout: 30 }
  }
  // Different arguments than the other handlers, so Claude Code does not collapse them.
  const listeners = (event: string): HookHandler[] =>
    opts.listener && LISTEN_ON.has(event)
      ? [command(LISTEN_EVENT, { timeout: LISTENER_TIMEOUT_SECONDS, async: true, asyncRewake: true })]
      : []
  hooks.SessionStart = [
    { hooks: [command('SessionStart', { timeout: TIMEOUTS.SessionStart }), ...listeners('SessionStart')] },
  ]
  hooks.SessionEnd = [{ hooks: [command('SessionEnd', { timeout: TIMEOUTS.SessionEnd })] }]
  for (const event of MCP_TOOL_HOOK_EVENTS) {
    const handler: McpToolHandler = {
      type: 'mcp_tool',
      server: opts.mcpServer,
      tool: HOOK_TOOL,
      input: hookInput(event),
      timeout: TIMEOUTS[event],
    }
    const handlers = [handler, ...(event === 'PreToolUse' ? [guard()] : []), ...listeners(event)]
    hooks[event] = [TOOL_EVENTS.has(event) ? { matcher: '*', hooks: handlers } : { hooks: handlers }]
  }
  return hooks
}

/** Whether a command line starts one of our programs, told by the path it is installed at. */
export function startsOfficemates(parts: unknown[]): boolean {
  return parts.some(
    (p) => typeof p === 'string' && /officemates/i.test(p) && /(hook\.mjs|cli\.mjs|main\.ts)/.test(p),
  )
}

/** Marker test used by setup/uninstall: a handler Officemates owns. */
export function isOfficematesHandler(h: unknown, mcpServer: string = MCP_SERVER_NAME): boolean {
  if (typeof h !== 'object' || h === null) return false
  const r = h as Record<string, unknown>
  if (r.type === 'command' && Array.isArray(r.args) && r.args[2] === GUARD_TAG) return true
  if (r.type === 'mcp_tool') return r.server === mcpServer && r.tool === HOOK_TOOL
  return r.type === 'command' && startsOfficemates([r.command, ...(Array.isArray(r.args) ? r.args : [])])
}
