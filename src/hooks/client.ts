// Command-hook entry point: `node dist/hook.mjs <event> [--vendor claude-code]`.
// Used for the events that cannot go through mcp_tool hooks (SessionStart, SessionEnd), for the asyncRewake
// listener (`listen`), which wakes an idle session when a message lands, and for the guard (`guard`).
// It must never break the agent session: every failure path exits 0 silently, except that the guard refuses.
import { existsSync } from 'node:fs'
import { GUARD_EVENT, LISTENER_TIMEOUT_SECONDS } from '../cli/claude-hooks'
import { printModeFromEnv } from '../daemon/ancestry'
import { IpcCallError, IpcClient } from '../shared/ipc-client'
import { daemonSocketPath, homePaths, officematesHome } from '../shared/paths'
import { forgetGate, guardAnswer } from './guard'

const STDIN_MAX = 8 * 1024 * 1024
/** A listener ends a little before Claude Code would kill it for taking longer than its hook timeout. */
const LISTEN_MAX_MS = LISTENER_TIMEOUT_SECONDS * 1000 - 30_000
/** The longest wait the daemon takes in one call. */
const LISTEN_CALL_MAX_MS = 24 * 60 * 60 * 1000
/**
 * A listener that never reached the daemon gives up quickly in a `claude -p` run, which stays open for as
 * long as a background hook does.
 */
const NEVER_CONNECTED_PRINT_MS = 8_000
/** In a session with a user, the MCP server is probably starting the daemon right now. */
const NEVER_CONNECTED_MS = 60_000
/**
 * After losing a daemon it was talking to (restart, upgrade), a listener keeps trying this long. Claude Code
 * starts the next one only at the next hook, so giving up early leaves an idle session deaf.
 */
const RECONNECT_MS = 60 * 60 * 1000
const BACKOFF_MAX_MS = 10_000
/** Variables passed to the daemon, with the longest value its schema takes (longer ones are left out). */
const ENV_KEYS = {
  OFFICEMATES_AGENT_ID: 40,
  OFFICEMATES_AGENT_NAME: 100,
  OFFICEMATES_AGENT_ROLE: 200,
  CLAUDE_PID: 20,
  CLAUDE_CODE_SESSION_ID: 100,
  CLAUDE_PROJECT_DIR: 4096,
  CLAUDE_CODE_ENTRYPOINT: 40,
  CLAUDE_CODE_SESSION_ATTENDED: 8,
  CURSOR_VERSION: 40,
} as const

/** Written by a person, so cut to the limit, as the MCP server does. Half an id or a path is worth nothing. */
const CUT = new Set(['OFFICEMATES_AGENT_NAME', 'OFFICEMATES_AGENT_ROLE'])

function readStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve(data)
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref()
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk: string) => {
      data += chunk
      if (data.length > STDIN_MAX) {
        data = ''
        finish()
      }
    })
    process.stdin.on('end', finish)
    process.stdin.on('error', finish)
  })
}

function pickEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, max] of Object.entries(ENV_KEYS)) {
    const v = process.env[k]
    if (!v) continue
    if (v.length <= max) env[k] = v
    else if (CUT.has(k)) env[k] = v.slice(0, max)
  }
  return env
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface HookAnswer {
  stdout?: string
  stderr?: string
  exitCode?: number
}

function emit(answer: HookAnswer | undefined): number {
  if (answer?.stdout) process.stdout.write(answer.stdout)
  if (answer?.stderr) process.stderr.write(answer.stderr)
  return answer?.exitCode === 2 ? 2 : 0
}

export interface ListenOptions {
  neverConnectedMs?: number
  reconnectMs?: number
  /** The longest wait per call. */
  callMs?: number
}

/**
 * Waits until the daemon wakes the session (exit 2) or retires this listener (exit 0, for example because a
 * newer one took over). Daemon restarts in between do not end it.
 */
export async function runListen(payload: Record<string, unknown>, opts: ListenOptions = {}): Promise<number> {
  const home = officematesHome()
  // Not joined to a hub: no daemon will ever answer, so there is nothing to wait for.
  if (!existsSync(homePaths(home).config)) return 0
  const env = pickEnv()
  const neverConnectedMs =
    opts.neverConnectedMs ?? (printModeFromEnv(env) === false ? NEVER_CONNECTED_MS : NEVER_CONNECTED_PRINT_MS)
  const reconnectMs = opts.reconnectMs ?? RECONNECT_MS
  const callMs = opts.callMs ?? LISTEN_CALL_MAX_MS
  const deadline = Date.now() + LISTEN_MAX_MS
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined
  const parent = process.ppid
  let backoff = 1000
  let patience = neverConnectedMs
  let downSince = Date.now()
  // A listener whose Claude Code process is gone has nobody to wake.
  while (Date.now() < deadline && process.ppid === parent) {
    let client: IpcClient | undefined
    try {
      client = await IpcClient.connect(daemonSocketPath(home), 1500)
      patience = reconnectMs
      backoff = 1000
      const timeoutMs = Math.min(callMs, deadline - Date.now())
      const until = Date.now() + timeoutMs
      const answer = await client.call<HookAnswer>(
        'listen',
        { pid: process.pid, ppid: parent, env, sessionId, timeoutMs },
        0,
      )
      // Only the time for this call ran out: ask again.
      if (answer?.exitCode !== 2 && Date.now() >= until) continue
      return emit(answer)
    } catch (err) {
      if (err instanceof IpcCallError && err.code !== 'unavailable' && err.code !== 'timeout') return 0
      // Lost a daemon we were connected to: the outage starts now.
      if (client) downSince = Date.now()
      const left = downSince + patience - Date.now()
      if (left <= 0) return 0
      await sleep(Math.min(backoff, left))
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
    } finally {
      client?.close()
    }
  }
  return 0
}

function parsePayload(raw: string): Record<string, unknown> | undefined {
  try {
    const payload: unknown = raw.trim() ? JSON.parse(raw) : {}
    return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export async function runHookClient(argv: string[]): Promise<number> {
  const event = argv[0]
  if (!event) return 0
  const vendorIdx = argv.indexOf('--vendor')
  const vendor = vendorIdx >= 0 && argv[vendorIdx + 1] ? argv[vendorIdx + 1] : 'claude-code'
  const record = parsePayload(await readStdin(5000))
  if (event === GUARD_EVENT) {
    const refusal = await guardAnswer(record, Number(argv[1]))
    if (refusal) process.stdout.write(refusal)
    return 0
  }
  if (!record) return 0
  if (event === 'listen') return runListen(record)
  if (event === 'SessionEnd') forgetGate(record.session_id, process.ppid)

  let client: IpcClient | undefined
  try {
    client = await IpcClient.connect(daemonSocketPath(officematesHome()), 1500)
    const answer = await client.call<HookAnswer>(
      'hook',
      {
        vendor,
        event,
        payload: record,
        via: 'command',
        pid: process.pid,
        ppid: process.ppid,
        env: pickEnv(),
      },
      // SessionEnd has a 1.5 s budget in Claude Code; everything else here is quick too.
      event === 'SessionEnd' ? 1200 : 5000,
    )
    return emit(answer)
  } catch {
    return 0
  } finally {
    client?.close()
  }
}

// Run when executed directly (dist/hook.mjs). The CLI imports runHookClient instead.
const isMain = /hook\.(m?js|ts)$/.test(process.argv[1] ?? '')
if (isMain) {
  runHookClient(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    () => {
      process.exitCode = 0
    },
  )
}
