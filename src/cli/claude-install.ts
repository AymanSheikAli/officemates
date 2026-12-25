import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isOfficematesHandler, PLUGIN_NAME } from './claude-hooks'
import { runClaudeWith, type ServerOwner } from './claude-mcp'
import { isRecord } from './claude-settings'
import { installPlan } from './self'
import {
  applyClaudeSetup,
  claudeConfigDir,
  isSetupCurrent,
  planClaudeSetup,
  readManifest,
  type SetupResult,
} from './setup-claude'

// Whether this user's Claude Code is connected to Officemates, through which install, and the quiet way to
// connect it that `up` and `join` use after they asked.

export interface ClaudeInstall {
  /** Installed as the Claude Code plugin; `version` when Claude Code recorded it. */
  plugin?: { version?: string }
  /** Hooks in the user settings, from `officemates setup claude` or added by hand. */
  settings: boolean
  /** Who registered the MCP server with our name for all projects. */
  mcpServer: ServerOwner
  /** The settings start this version of Officemates from where it is installed now. */
  current: boolean
}

function readJson(path: string): Record<string, unknown> {
  try {
    const json: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(json) ? json : {}
  } catch {
    return {}
  }
}

const isOurPlugin = (key: string): boolean => key.startsWith(`${PLUGIN_NAME}@`)

function pluginInstall(configDir: string, settings: Record<string, unknown>): ClaudeInstall['plugin'] {
  const enabled = isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {}
  const key = Object.keys(enabled).find((k) => isOurPlugin(k) && enabled[k] !== false)
  const installed = readJson(join(configDir, 'plugins', 'installed_plugins.json')).plugins
  const records = isRecord(installed) ? installed : {}
  // Switched off in the settings: installed, but its hooks do not run.
  const found = key ?? Object.keys(records).find((k) => isOurPlugin(k) && enabled[k] !== false)
  if (!found) return undefined
  const record: unknown = [records[found]].flat()[0]
  const version = isRecord(record) ? record.version : undefined
  return typeof version === 'string' ? { version } : {}
}

function hasOurHooks(settings: Record<string, unknown>): boolean {
  if (!isRecord(settings.hooks)) return false
  return Object.values(settings.hooks)
    .flat()
    .some((g) => isRecord(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isOfficematesHandler(h)))
}

function planFor(home: string, env: NodeJS.ProcessEnv) {
  const previous = readManifest(home)
  // Setting up again keeps the choice made with --no-allow.
  const allowTools = !previous || previous.allow.length > 0
  return planClaudeSetup({ plan: installPlan(env), home, env, allowTools })
}

export function claudeInstall(home: string, env: NodeJS.ProcessEnv = process.env): ClaudeInstall {
  const configDir = claudeConfigDir(env)
  const settings = readJson(join(configDir, 'settings.json'))
  const plan = planFor(home, env)
  const plugin = pluginInstall(configDir, settings)
  return {
    ...(plugin ? { plugin } : {}),
    settings: hasOurHooks(settings) || plan.previous !== undefined,
    mcpServer: plan.server,
    current: isSetupCurrent(plan),
  }
}

export const isConnected = (install: ClaudeInstall): boolean =>
  install.plugin !== undefined || install.settings

/**
 * Whether setting up would change something: Claude Code is not connected, or by an install that has moved
 * since, or by a setup that was not finished or lost its record.
 */
export const needsSetup = (install: ClaudeInstall): boolean =>
  install.plugin === undefined && !install.current

/** Connects Claude Code for every session, or brings an earlier setup up to date. Prints nothing. */
export function connectClaude(home: string, bin: string): Promise<SetupResult> {
  return applyClaudeSetup(planFor(home, process.env), home, runClaudeWith(bin))
}
