import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isAtLeast, VERSION } from '../../shared/version'
import { type ClaudeInstall, claudeInstall } from '../claude-install'
import { REMOVE_COMMAND } from '../claude-mcp'
import { type AgentReport, cannotBeWoken } from '../daemon-status'
import { claudeBin, codexBin, versionOf } from '../detect'
import { CODEX_BLOCK_BEGIN, codexHome } from '../setup-codex'
import type { Check } from './check'

// Checks of the agents on this computer: is Claude Code or Codex connected, and does a message wake them.

const SETUP = 'officemates setup claude'

function checkPlugin(plugin: NonNullable<ClaudeInstall['plugin']>): Check {
  const id = 'claude-setup'
  if (plugin.version && !isAtLeast(plugin.version, VERSION)) {
    const message = `the Claude Code plugin is ${plugin.version}, this is ${VERSION}`
    return { id, status: 'warn', message, hint: 'Update it in Claude Code: /plugin' }
  }
  return { id, status: 'ok', message: 'installed as the Claude Code plugin' }
}

function checkClaudeSetup(install: ClaudeInstall): Check {
  const id = 'claude-setup'
  if (install.plugin && install.settings) {
    return {
      id,
      status: 'warn',
      message: 'Officemates is installed twice (plugin and `setup claude`): every hook runs twice',
      hint: 'Keep one: officemates uninstall claude, or uninstall the plugin.',
    }
  }
  if (install.plugin) return checkPlugin(install.plugin)
  if (!install.settings) {
    const message = 'Claude Code sessions do not join the office on their own'
    return { id, status: 'warn', message, hint: `For every session: ${SETUP}. For one: officemates claude` }
  }
  if (install.mcpServer === 'foreign') {
    const message = 'the hooks are there, but another MCP server has the name officemates'
    return { id, status: 'warn', message, hint: `Remove it: ${REMOVE_COMMAND}. Then run: ${SETUP}` }
  }
  if (install.mcpServer === 'none') {
    const message = 'the hooks are there, but the MCP server is not registered'
    return { id, status: 'warn', message, hint: `Run it again: ${SETUP}` }
  }
  if (!install.current) {
    const message = 'the hooks in your Claude Code settings are from another version, or were changed'
    return { id, status: 'warn', message, hint: `Bring them up to date: ${SETUP}` }
  }
  return { id, status: 'ok', message: 'connected through your Claude Code user settings' }
}

async function checkClaude(home: string, env: NodeJS.ProcessEnv): Promise<Check[]> {
  const claude = claudeBin(env)
  if (!claude) return [{ id: 'claude', status: 'info', message: 'Claude Code not found on PATH' }]
  const version = await versionOf(claude, env)
  return [
    { id: 'claude', status: 'ok', message: `Claude Code ${version ?? '(version unknown)'}` },
    checkClaudeSetup(claudeInstall(home, env)),
    {
      id: 'claude-trust',
      status: 'info',
      message: 'Claude Code runs hooks only in folders you trusted (it asks once per project)',
    },
  ]
}

function checkCodex(env: NodeJS.ProcessEnv): Check[] {
  const config = join(codexHome(env), 'config.toml')
  const connected = existsSync(config) && readFileSync(config, 'utf8').includes(CODEX_BLOCK_BEGIN)
  if (connected) {
    const message = 'Codex is set up (experimental); trust the hooks once in /hooks'
    return [{ id: 'codex', status: 'ok', message }]
  }
  if (!codexBin(env)) return []
  const message = 'Codex found; `officemates setup codex` connects it (experimental)'
  return [{ id: 'codex', status: 'info', message }]
}

/** Idle sessions that a message cannot wake: it would sit there until somebody types. */
function checkListeners(agents: AgentReport[]): Check[] {
  const id = 'listeners'
  const deaf = agents.filter(cannotBeWoken)
  if (deaf.length > 0) {
    return [
      {
        id,
        status: 'warn',
        message: `messages cannot wake: ${deaf.map((a) => a.handle ?? a.name).join(', ')}`,
        hint: 'Send each one any prompt; it listens after its turn. If this comes back, restart that session.',
      },
    ]
  }
  const listening = agents.filter((a) => a.online !== false && a.listening).length
  if (listening === 0) return []
  return [{ id, status: 'ok', message: `every idle Claude Code session wakes on a message (${listening})` }]
}

export async function checkAgents(
  home: string,
  agents: AgentReport[],
  env: NodeJS.ProcessEnv,
): Promise<Check[]> {
  return [...(await checkClaude(home, env)), ...checkCodex(env), ...checkListeners(agents)]
}
