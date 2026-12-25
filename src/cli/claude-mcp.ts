import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MCP_SERVER_NAME, startsOfficemates } from './claude-hooks'
import { isRecord, same } from './claude-settings'
import type { LaunchSpec } from './self'

// The user-scope registration of our MCP server in Claude Code: read from its own record, changed only
// through `claude mcp add` and `claude mcp remove`.

export type RunClaude = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

export function runClaudeWith(bin: string, env: NodeJS.ProcessEnv = process.env): RunClaude {
  return (args) =>
    new Promise((resolve) => {
      execFile(bin, args, { env, timeout: 60_000, encoding: 'utf8' }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
      })
    })
}

export const REMOVE_ARGS = ['mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME]
/** The same as a command to type. */
export const REMOVE_COMMAND = `claude ${REMOVE_ARGS.join(' ')}`

/** Who registered the server that has our name: this program, somebody else, or nobody. */
export type ServerOwner = 'ours' | 'foreign' | 'none'

/**
 * The user-scope servers as Claude Code recorded them (next to its folder, or inside it when
 * CLAUDE_CONFIG_DIR is set). Undefined when there is no record to read.
 */
function userServers(env: NodeJS.ProcessEnv): Record<string, unknown> | undefined {
  try {
    const path = join(env.CLAUDE_CONFIG_DIR || env.HOME || homedir(), '.claude.json')
    const { mcpServers } = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: unknown }
    return isRecord(mcpServers) ? mcpServers : undefined
  } catch {
    return undefined
  }
}

/** Whether a registered server is this program, from any place it was ever installed at. */
function isOurServer(server: unknown, known: LaunchSpec[]): boolean {
  if (!isRecord(server) || !Array.isArray(server.args)) return false
  const { command, args } = server
  if (known.some((k) => k.command === command && same(k.args, args))) return true
  const parts = [command, ...args]
  const byName = parts.some((p) => typeof p === 'string' && /(^|\/)officemates$/.test(p))
  return args.at(-1) === 'mcp' && (byName || startsOfficemates(parts))
}

/**
 * Who owns the registration under our name. `recorded` is what our own record says, for a Claude Code whose
 * record cannot be read; `known` are commands that are ours without having our name in them.
 */
export function serverOwner(env: NodeJS.ProcessEnv, recorded: boolean, known: LaunchSpec[]): ServerOwner {
  const servers = userServers(env)
  if (!servers) return recorded ? 'ours' : 'none'
  const server = servers[MCP_SERVER_NAME]
  if (server === undefined) return 'none'
  return isOurServer(server, known) ? 'ours' : 'foreign'
}

export const FOREIGN_SERVER = `Another MCP server named ${MCP_SERVER_NAME} is registered in Claude Code. To make room: ${REMOVE_COMMAND}`

const firstLine = (r: { code: number; stdout: string; stderr: string }): string =>
  (r.stderr || r.stdout).trim().split('\n')[0] || `exit code ${r.code}`

/** Registers our server; `replace` takes out the one that an earlier setup registered. Returns what went wrong. */
export async function registerServer(
  addArgs: string[],
  replace: boolean,
  runClaude: RunClaude,
): Promise<string | undefined> {
  if (replace) await runClaude(REMOVE_ARGS)
  const res = await runClaude(addArgs)
  if (res.code === 0) return undefined
  const why = firstLine(res)
  return /already exists/i.test(why) ? FOREIGN_SERVER : `claude mcp add failed: ${why}`
}

/** Removes the registration. Returns what went wrong. */
export async function unregisterServer(runClaude: RunClaude): Promise<string | undefined> {
  const res = await runClaude(REMOVE_ARGS)
  return res.code === 0 ? undefined : `claude mcp remove failed: ${firstLine(res)}`
}
