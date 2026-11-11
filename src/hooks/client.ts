// Hook entry point: `node dist/hook.mjs <event> [--vendor claude-code]`.
// Reads the hook payload from stdin, forwards it to the local daemon and prints the daemon's answer.
// It must never break the agent session: every failure path exits 0 silently.
import { IpcClient } from '../shared/ipc-client'
import { daemonSocketPath, officematesHome } from '../shared/paths'

const LONG_EVENTS: Record<string, number> = {
  Stop: 15 * 60_000,
  SubagentStop: 15 * 60_000,
  PreToolUse: 10 * 60_000,
}
const STDIN_MAX = 8 * 1024 * 1024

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

  let client: IpcClient | undefined
  try {
    client = await IpcClient.connect(daemonSocketPath(officematesHome()), 1500)
    const result = await client.call<{ stdout?: string; stderr?: string; exitCode?: number }>(
      'hook',
      {
        vendor,
        event,
        payload,
        pid: process.pid,
        ppid: process.ppid,
        env: process.env.OFFICEMATES_AGENT_ID ? { OFFICEMATES_AGENT_ID: process.env.OFFICEMATES_AGENT_ID } : {},
      },
      LONG_EVENTS[event] ?? 5000,
    )
    if (result?.stdout) process.stdout.write(result.stdout)
    if (result?.stderr) process.stderr.write(result.stderr)
    return result?.exitCode === 2 ? 2 : 0
  } catch {
    return 0
  } finally {
    client?.close()
  }
}

// Run when executed directly (dist/hook.mjs). The CLI imports runHookClient instead.
const isMain = (() => {
  try {
    const entry = process.argv[1] ?? ''
    return /hook\.(m?js|ts)$/.test(entry)
  } catch {
    return false
  }
})()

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
