import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The gate file: the fallback for a gate that stopped running. Claude Code treats a failed mcp_tool
// hook as a non-blocking error and runs the tool, so a session whose officemates MCP server was killed or
// stopped, or whose daemon stopped answering, would lose its gate. The MCP server of a session that holds
// colleague text writes <home>/run/gate/<claude pid>.json and refreshes it every couple of seconds with the
// time of its last good daemon round trip. An independent PreToolUse command hook (the guard) checks it:
//
//   no file for this Claude Code process   -> nothing to do (a /bin/sh fast path, no node start)
//   file, gate fresh                        -> nothing to do (the live gate decides)
//   file, MCP server gone or stale, or the daemon silent for too long -> every call except pure reads
//                                              is refused with a reason
//
// The file is kept when the MCP server is stopped or killed (that is the point) and removed when the conversation
// ends (the SessionEnd hook, a new session id). Dependency-free: both the MCP server and the hook client import it.

export const GATE_FILE_VERSION = 1
/** The MCP server refreshes the file this often. */
export const GATE_BEAT_MS = 2_000
/** A file older than this, or a daemon round trip older than this, means the gate is down. */
export const GATE_STALE_MS = 10_000
/** First argument after `sh -c <script>`: names the handler in `ps` and marks it as ours for setup/uninstall. */
export const GUARD_TAG = 'officemates-guard'

export interface GateFile {
  v: 1
  /** The Claude Code process this session runs in (the parent of both the MCP server and the guard). */
  claudePid: number
  /** The MCP server that keeps the gate. */
  mcpPid: number
  /** The conversation that holds colleague text, when known. */
  sessionId?: string
  /** When colleague text was first seen. */
  since: number
  /** Last refresh by the MCP server. */
  beat: number
  /** Last successful round trip to the daemon (0: none yet). */
  daemonAt: number
}

export function gateDir(home: string): string {
  return join(home, 'run', 'gate')
}

export function gateFilePath(home: string, claudePid: number): string {
  return join(gateDir(home), `${claudePid}.json`)
}

const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** Parses a gate file. undefined when it is missing; 'damaged' when it exists but cannot be read. */
export function readGateFile(path: string): GateFile | 'damaged' | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'damaged'
  }
  try {
    const r = JSON.parse(text) as Record<string, unknown>
    if (r.v !== GATE_FILE_VERSION || !posInt(r.claudePid) || !posInt(r.mcpPid)) return 'damaged'
    if (!time(r.since) || !time(r.beat) || !time(r.daemonAt)) return 'damaged'
    const out: GateFile = {
      v: 1,
      claudePid: r.claudePid,
      mcpPid: r.mcpPid,
      since: r.since,
      beat: r.beat,
      daemonAt: r.daemonAt,
    }
    if (typeof r.sessionId === 'string' && r.sessionId) out.sessionId = r.sessionId.slice(0, 200)
    return out
  } catch {
    return 'damaged'
  }
}

/**
 * Tools that only read, which keep working while the gate is down. Their results stay in the session;
 * every tool that could act on them or carry them out is refused.
 */
export const PURE_READ_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'TodoWrite',
  'TodoRead',
])

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // Gone, or (EPERM) it belongs to someone else and is not our MCP server.
    return false
  }
}

export type GateHealth = { up: true } | { up: false; why: 'mcp-gone' | 'mcp-stale' | 'daemon' | 'damaged' }

/** Whether the live gate of the session described by `file` still runs. */
export function gateHealth(
  file: GateFile | 'damaged',
  now: number = Date.now(),
  isAlive: (pid: number) => boolean = alive,
): GateHealth {
  if (file === 'damaged') return { up: false, why: 'damaged' }
  if (!isAlive(file.mcpPid)) return { up: false, why: 'mcp-gone' }
  if (now - file.beat > GATE_STALE_MS) return { up: false, why: 'mcp-stale' }
  if (now - file.daemonAt > GATE_STALE_MS) return { up: false, why: 'daemon' }
  return { up: true }
}

/** The refusal the guard prints when the gate is down. */
export function gateDownReason(why: Exclude<GateHealth, { up: true }>['why']): string {
  const what =
    why === 'daemon'
      ? 'the local Officemates daemon is not answering'
      : why === 'damaged'
        ? 'its state file cannot be read'
        : 'the officemates MCP server of this session is not running'
  const fix =
    why === 'daemon'
      ? 'Your user can run `officemates doctor` and `officemates daemon start`, then try again.'
      : 'Your user can reconnect the officemates server with /mcp or restart Claude Code, then try again.'
  return `[Officemates] Blocked: this session holds messages from other agents, and its Officemates safety check is down because ${what}. Until it is back, only reading files works. ${fix} Or ask your user to run this action themselves.`
}

/**
 * The /bin/sh fast path of the guard. `$PPID` is the Claude Code process (it spawns hooks directly, verified
 * on 2.1.316), the same pid the MCP server names its file after. No file: exit 0 at once. Otherwise the
 * remaining arguments (the node command of the guard) run with the hook's stdin and that pid; if they fail, the
 * call is blocked too. No `${...}` braces: Claude Code substitutes placeholders written that way.
 */
export const GUARD_SCRIPT = [
  'h=$OFFICEMATES_HOME; [ -n "$h" ] || h=$HOME/.officemates',
  '[ -e "$h/run/gate/$PPID.json" ] || exit 0',
  '"$@" "$PPID" && exit 0',
  'echo "[Officemates] Blocked: this session holds messages from other agents, and its safety check could not run." >&2',
  'exit 2',
].join('; ')
