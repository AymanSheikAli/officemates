import { execFileSync, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { acquireLock } from '../shared/lock'
import { type LaunchSpec, selfLaunch, withoutSessionEnv } from './self'

// Starts this CLI again as a process of its own that survives the terminal: the daemon and the background hub.

const LOG_ROTATE_BYTES = 5 * 1024 * 1024
const LOG_READ_MAX_BYTES = 4 * 1024 * 1024
const LOCK_STALE_MS = 30_000
const POLL_MS = 100

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Calls `probe` until it answers something, or until the time is up. */
export async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const answer = await probe()
    if (answer !== undefined) return answer
    if (Date.now() >= deadline) return undefined
    await sleep(POLL_MS)
  }
}

/**
 * The command line of a process, or '' when there is none to read. Compare only plain ASCII parts of it:
 * without a UTF-8 locale `ps` writes other characters in a form of its own.
 */
export function commandLineOf(pid: number): string {
  try {
    // Small Linux images come without ps.
    if (process.platform === 'linux')
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim()
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim()
  } catch {
    return ''
  }
}

/** Keeps one previous generation of a log that only ever grows. */
function rotateIfLarge(path: string): void {
  try {
    if (statSync(path).size > LOG_ROTATE_BYTES) renameSync(path, `${path}.1`)
  } catch {}
}

function logTail(path: string, from: number, chars = 2000): string {
  try {
    if (statSync(path).size > LOG_READ_MAX_BYTES + from) return ''
    return readFileSync(path).subarray(from).toString('utf8').slice(-chars).trim()
  } catch {
    return ''
  }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

export interface BackgroundOptions<T> {
  /** What starts, as error messages call it ("the daemon"). */
  what: string
  /** Arguments for this CLI. */
  args: string[]
  /** Its answer once it is up. */
  probe: () => Promise<T | undefined>
  lockPath: string
  /** Receives stdout and stderr. */
  logPath: string
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** How to run this CLI again; defaults to selfLaunch(). */
  launch?: LaunchSpec
}

export interface BackgroundResult<T> {
  /** 'running': it was already up, or another process started it meanwhile. */
  status: 'running' | 'started'
  pid?: number
  answer: T
}

/**
 * Starts the process unless it already answers. The lock makes concurrent starters (several MCP servers
 * launching at once, `officemates up` typed twice) end up with one process.
 */
export async function startInBackground<T>(o: BackgroundOptions<T>): Promise<BackgroundResult<T>> {
  const running = await o.probe()
  if (running !== undefined) return { status: 'running', answer: running }
  const lock = await acquireLock(o.lockPath, { timeoutMs: o.timeoutMs, staleMs: LOCK_STALE_MS })
  if (!lock) {
    const answer = await waitFor(o.probe, 2_000)
    if (answer !== undefined) return { status: 'running', answer }
    throw new Error(`another process is starting ${o.what} and it did not come up in time`)
  }
  try {
    const again = await o.probe()
    if (again !== undefined) return { status: 'running', answer: again }
    return await spawnAndWait(o)
  } finally {
    lock.release()
  }
}

async function spawnAndWait<T>(o: BackgroundOptions<T>): Promise<BackgroundResult<T>> {
  mkdirSync(dirname(o.logPath), { recursive: true, mode: 0o700 })
  rotateIfLarge(o.logPath)
  const logStart = sizeOf(o.logPath)
  const log = openSync(o.logPath, 'a', 0o600)
  const launch = o.launch ?? selfLaunch(o.env)
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(launch.command, [...launch.args, ...o.args], {
      detached: true,
      stdio: ['ignore', log, log],
      cwd: o.cwd,
      env: withoutSessionEnv(o.env),
    })
  } finally {
    closeSync(log)
  }
  child.unref()
  let ended: string | undefined
  child.once('exit', (code, signal) => {
    ended = signal ? `signal ${signal}` : `exit code ${code}`
  })
  child.once('error', (e) => {
    ended = e.message
  })
  const deadline = Date.now() + o.timeoutMs
  while (Date.now() < deadline && ended === undefined) {
    const answer = await o.probe()
    if (answer !== undefined) return { status: 'started', ...(child.pid ? { pid: child.pid } : {}), answer }
    await sleep(POLL_MS)
  }
  const tail = logTail(o.logPath, logStart)
  const why = ended
    ? `${o.what} stopped during startup (${ended})`
    : `${o.what} did not answer within ${Math.round(o.timeoutMs / 1000)} s`
  throw new Error(tail ? `${why}:\n${tail}` : why)
}
