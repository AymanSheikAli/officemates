// Command-hook entry point: `node dist/hook.mjs <event> [--vendor claude-code]`.
// Used for the events that cannot go through mcp_tool hooks (SessionStart, SessionEnd) and for the
// asyncRewake Stop listener (`listen`), which wakes an idle session when a colleague's message lands.
// It must never break the agent session: every failure path exits 0 silently.
import { IpcCallError, IpcClient } from '../shared/ipc-client'
import { daemonSocketPath, officematesHome } from '../shared/paths'

const STDIN_MAX = 8 * 1024 * 1024
const LISTEN_MAX_MS = 12 * 60 * 60 * 1000
const ENV_KEYS = [
  'OFFICEMATES_AGENT_ID',
  'CLAUDE_PID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PROJECT_DIR',
  'CURSOR_VERSION',
] as const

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
  for (const k of ENV_KEYS) {
    const v = process.env[k]
    if (v) env[k] = v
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

async function runListen(payload: Record<string, unknown>): Promise<number> {
  // Keep listening across daemon restarts until the deadline; the daemon decides when to wake (exit 2)
  // or to retire this listener (exit 0, e.g. superseded by a newer listener for the same session).
  const deadline = Date.now() + LISTEN_MAX_MS
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined
  let backoff = 1000
  while (Date.now() < deadline) {
    let client: IpcClient | undefined
    try {
      client = await IpcClient.connect(daemonSocketPath(officematesHome()), 1500)
      backoff = 1000
      const answer = await client.call<HookAnswer>(
        'listen',
        { pid: process.pid, ppid: process.ppid, env: pickEnv(), sessionId, timeoutMs: deadline - Date.now() },
        0,
      )
      return emit(answer)
    } catch (err) {
      if (err instanceof IpcCallError && err.code !== 'unavailable' && err.code !== 'timeout') return 0
      await sleep(backoff)
      backoff = Math.min(backoff * 2, 30_000)
    } finally {
      client?.close()
    }
  }
  return 0
}

export async function runHookClient(argv: string[]): Promise<number> {
  const event = argv[0]
  if (!event) return 0
  const vendorIdx = argv.indexOf('--vendor')
  const vendor = vendorIdx >= 0 && argv[vendorIdx + 1] ? argv[vendorIdx + 1] : 'claude-code'
  const raw = await readStdin(5000)
  let payload: unknown
  try {
    payload = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    return 0
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return 0
  const record = payload as Record<string, unknown>

  if (event === 'listen') return runListen(record)

  let client: IpcClient | undefined
  try {
    client = await IpcClient.connect(daemonSocketPath(officematesHome()), 1500)
    const answer = await client.call<HookAnswer>(
      'hook',
      { vendor, event, payload: record, via: 'command', pid: process.pid, ppid: process.ppid, env: pickEnv() },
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
