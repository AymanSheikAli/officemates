import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { canonicalJson } from '../shared/canonical'
import {
  ALLOW_RULE,
  buildClaudeHooks,
  DENY_HOOK_RULE,
  type HookGroup,
  type HooksConfig,
  MCP_SERVER_NAME,
} from './claude-hooks'
import type { InstallPlan } from './self'
import { UsageError } from './ui'

// Per-run Claude Code configuration for `officemates claude` and resident agents: our hooks (pinned to
// absolute node + dist paths) plus an mcp-config naming the server `officemates`. Nothing is written to
// the user's own Claude Code settings.

export interface ClaudeSettings {
  hooks: HooksConfig
  permissions: { allow: string[]; deny: string[] }
  crossSessionInbound?: 'accept' | 'hold' | 'refuse'
  [key: string]: unknown
}

export interface SettingsOptions {
  /** Interactive sessions get the idle listener; residents are woken through stdin. */
  listener: boolean
  /** Pre-approve the officemates tools (needed in -p; avoids a prompt per call interactively). */
  allowTools: boolean
  /** Residents: refuse Claude Code's native same-machine messages so replies go through the hub. */
  refuseNativeInbound?: boolean
  /** Extra deny rules (residents deny SendMessage and ListAgents). */
  deny?: string[]
}

export function buildClaudeSettings(plan: InstallPlan, opts: SettingsOptions): ClaudeSettings {
  const settings: ClaudeSettings = {
    hooks: buildClaudeHooks({ mcpServer: MCP_SERVER_NAME, hookCommand: plan.hook, listener: opts.listener }),
    permissions: { allow: opts.allowTools ? [ALLOW_RULE] : [], deny: [DENY_HOOK_RULE, ...(opts.deny ?? [])] },
  }
  if (opts.refuseNativeInbound) settings.crossSessionInbound = 'refuse'
  return settings
}

export interface McpConfig {
  mcpServers: Record<string, { type: 'stdio'; command: string; args: string[]; env?: Record<string, string> }>
}

export function buildMcpConfig(plan: InstallPlan, env: Record<string, string> = {}): McpConfig {
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: 'stdio',
        command: plan.mcp.command,
        args: plan.mcp.args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      },
    },
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a ?? null) === canonicalJson(b ?? null)
  } catch {
    return JSON.stringify(a) === JSON.stringify(b)
  }
}

/**
 * Adds our hooks and permission rules to settings the user passed with --settings. Their keys win
 * everywhere else; hook groups are appended per event, skipping exact duplicates.
 */
export function mergeSettings(user: unknown, ours: ClaudeSettings): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(user) ? structuredClone(user) : {}
  const hooks: Record<string, unknown> = isRecord(base.hooks) ? base.hooks : {}
  for (const [event, groups] of Object.entries(ours.hooks)) {
    const existing: unknown[] = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : []
    for (const group of groups as HookGroup[]) {
      if (!existing.some((g) => sameJson(g, group))) existing.push(group)
    }
    hooks[event] = existing
  }
  base.hooks = hooks
  const perms: Record<string, unknown> = isRecord(base.permissions) ? base.permissions : {}
  for (const key of ['allow', 'deny'] as const) {
    const list: unknown[] = Array.isArray(perms[key]) ? [...(perms[key] as unknown[])] : []
    for (const rule of ours.permissions[key]) if (!list.includes(rule)) list.push(rule)
    if (list.length > 0) perms[key] = list
  }
  base.permissions = perms
  if (ours.crossSessionInbound && base.crossSessionInbound === undefined) {
    base.crossSessionInbound = ours.crossSessionInbound
  }
  return base
}

/** --settings takes a file path or inline JSON, like Claude Code itself. */
export function loadSettingsArg(value: string, cwd = process.cwd()): unknown {
  const trimmed = value.trim()
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed)
    } catch (e) {
      throw new UsageError(
        `--settings is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        'claude',
      )
    }
  }
  const path = resolve(cwd, value)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new UsageError(`cannot read the settings file ${path}`, 'claude')
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new UsageError(`${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`, 'claude')
  }
}

export interface SplitArgs {
  /** Values of every --settings the user passed, in order. */
  settings: string[]
  /** Everything else, untouched and in order. */
  rest: string[]
}

/** Pulls `--settings X` / `--settings=X` out of claude's argv (after `--`, nothing is touched). */
export function splitSettingsArgs(argv: string[]): SplitArgs {
  const settings: string[] = []
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--') {
      rest.push(...argv.slice(i))
      break
    }
    if (arg === '--settings') {
      const value = argv[i + 1]
      if (value === undefined) throw new UsageError('--settings needs a file path or JSON', 'claude')
      settings.push(value)
      i++
      continue
    }
    if (arg.startsWith('--settings=')) {
      settings.push(arg.slice('--settings='.length))
      continue
    }
    rest.push(arg)
  }
  return { settings, rest }
}

/**
 * Claude Code's variadic options (--mcp-config <configs...>) would swallow a following prompt, so our
 * flags use the `--flag=value` form, which never consumes the next argument.
 */
export function wrapperArgv(settingsPath: string, mcpConfigPath: string, rest: string[]): string[] {
  return [`--settings=${settingsPath}`, `--mcp-config=${mcpConfigPath}`, ...rest]
}
