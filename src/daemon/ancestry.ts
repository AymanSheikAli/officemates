import type { ProcessSource, ProcInfo } from '../shared/process'
import type { Vendor } from '../shared/protocol'

// Process ancestry, used only when the caller cannot name the agent runtime directly (an MCP server
// started through npx or a shell wrapper). Claude Code gives hooks CLAUDE_PID and a directly spawned MCP
// server has the runtime as its parent, so most lookups never get here.

function firstToken(args: string): string {
  const t = args.trim().split(/\s+/)[0] ?? ''
  return t.slice(t.lastIndexOf('/') + 1)
}

/** Which agent runtime a process is, if any. Strict on purpose: plugin paths often contain "claude". */
export function runtimeVendor(info: Pick<ProcInfo, 'args'>): Vendor | undefined {
  const args = info.args
  const exe = firstToken(args)
  if (exe === 'claude' || exe === 'claude.exe') return 'claude-code'
  if (/\/claude\/versions\/[^/\s]+(\s|$)/.test(args)) return 'claude-code'
  if (/@anthropic-ai\/claude-code\/cli\.(m?js)\b/.test(args)) return 'claude-code'
  if (exe === 'codex' || /@openai\/codex\//.test(args)) return 'codex'
  return undefined
}

const PRINT_FLAGS = new Set(['-p', '--print'])
/** Claude Code options that take a value (the value may not start with '-'). */
const VALUE_OPTIONS = new Set([
  '--model',
  '--fallback-model',
  '--settings',
  '--setting-sources',
  '--mcp-config',
  '--session-id',
  '--resume',
  '-r',
  '--append-system-prompt',
  '--system-prompt',
  '--output-format',
  '--input-format',
  '--permission-mode',
  '--permission-prompt-tool',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--tools',
  '--add-dir',
  '--agents',
  '--agent',
  '--plugin-dir',
  '--max-turns',
  '--max-budget-usd',
  '--json-schema',
  '--betas',
  '--debug-file',
])
/** Options known to take no value. */
const FLAG_OPTIONS = new Set([
  '-c',
  '--continue',
  '--verbose',
  '--debug',
  '-d',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--strict-mcp-config',
  '--include-partial-messages',
  '--include-hook-events',
  '--replay-user-messages',
  '--ide',
  '--bare',
  '--fork-session',
  '--chrome',
  '--no-chrome',
])

/**
 * `claude -p` / `--print`: an unattended run. Claude Code keeps such a run open while background hooks
 * are pending, so the idle listener must not park in one. With the exact argv (Linux) the flag must be an
 * argument of its own. `ps` joins argv with spaces, so an initial prompt such as "add mkdir -p to it"
 * looks like flags: there only leading options count, up to the first word that is neither an option nor
 * an option's value. Hooks prefer printModeFromEnv, which does not guess.
 */
export function isPrintMode(info: Pick<ProcInfo, 'args' | 'argv'> | undefined): boolean {
  if (!info) return false
  if (info.argv) return info.argv.slice(1).some((t) => PRINT_FLAGS.has(t))
  const tokens = info.args.trim().split(/\s+/).slice(1)
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string
    if (PRINT_FLAGS.has(t)) return true
    if (!t.startsWith('-')) return false
    if (t.includes('=') || FLAG_OPTIONS.has(t)) continue
    const next = tokens[i + 1]
    // A value-taking option (known, or unknown and followed by a word) uses up the next token.
    if (next !== undefined && !next.startsWith('-') && (VALUE_OPTIONS.has(t) || !FLAG_OPTIONS.has(t))) i++
  }
  return false
}

/**
 * Print mode as Claude Code tells its hooks: CLAUDE_CODE_SESSION_ATTENDED=0 and CLAUDE_CODE_ENTRYPOINT=sdk-*
 * in `claude -p` runs (seen on 2.1.316), `cli` interactively. Undefined when neither is set.
 */
export function printModeFromEnv(env: {
  CLAUDE_CODE_ENTRYPOINT?: string | undefined
  CLAUDE_CODE_SESSION_ATTENDED?: string | undefined
}): boolean | undefined {
  const attended = env.CLAUDE_CODE_SESSION_ATTENDED
  if (attended === '0') return true
  if (attended === '1') return false
  const entry = env.CLAUDE_CODE_ENTRYPOINT
  if (!entry) return undefined
  if (entry.startsWith('sdk')) return true
  if (entry === 'cli') return false
  return undefined
}

export interface RuntimeHit {
  pid: number
  vendor: Vendor
  start?: string
}

/** Walks up from `pid` (inclusive) to the nearest agent runtime. */
export function findRuntime(pid: number, source: ProcessSource, maxDepth = 8): RuntimeHit | undefined {
  let cur = pid
  const seen = new Set<number>()
  for (let depth = 0; depth < maxDepth && cur > 1 && !seen.has(cur); depth++) {
    seen.add(cur)
    const info = source.info(cur)
    if (!info) return undefined
    const vendor = runtimeVendor(info)
    if (vendor)
      return info.start === undefined ? { pid: cur, vendor } : { pid: cur, vendor, start: info.start }
    cur = info.ppid
  }
  return undefined
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish'])
const PACKAGE_RUNNER = /(?:^|\/)(?:npx|npm|pnpm|yarn|bunx)(?:-cli)?(?:\.c?js)?(?=\s|$)/

/** A process that only launched the one below it: a shell, npx, or npm, which `ps` shows as "npm exec". */
function isWrapper(args: string): boolean {
  if (SHELLS.has(firstToken(args).replace(/^-/, ''))) return true
  return PACKAGE_RUNNER.test(args.trim().split(/\s+/).slice(0, 2).join(' '))
}

/**
 * The agent runtime that started an MCP server through a wrapper. Hooks name the runtime itself, so a server
 * known only by its wrapper would never be matched with the idle listener of its session. Undefined when
 * `pid` is no wrapper: whatever else is further up does not belong to this server.
 */
export function runtimeBehindWrapper(pid: number, source: ProcessSource): RuntimeHit | undefined {
  let info = source.info(pid)
  for (let depth = 0; depth < 6 && info && isWrapper(info.args) && !runtimeVendor(info); depth++) {
    const parent = source.info(info.ppid)
    const vendor = parent && runtimeVendor(parent)
    if (parent && vendor)
      return { pid: parent.pid, vendor, ...(parent.start === undefined ? {} : { start: parent.start }) }
    info = parent
  }
  return undefined
}
