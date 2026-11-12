import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { errorMessage } from '../shared/errors'
import type { HelloParams, HelloResult } from '../shared/ipc'
import { IpcClient } from '../shared/ipc-client'
import { homePaths } from '../shared/paths'
import { VERSION } from '../shared/version'
import { acquireLock, pidAlive } from './lock'
import { type LaunchSpec, selfLaunch, withoutSessionEnv } from './self'

export type IpcClientKind = HelloParams['client']

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const DAEMON_OUT_LOG = 'daemon.out'

export async function connectDaemon(
  home: string,
  client: IpcClientKind,
  timeoutMs = 1500,
): Promise<{ ipc: IpcClient; hello: HelloResult }> {
  const ipc = await IpcClient.connect(homePaths(home).socket, timeoutMs)
  try {
    const hello = await ipc.call<HelloResult>('hello', { client, version: VERSION }, timeoutMs)
    return { ipc, hello }
  } catch (e) {
    ipc.close()
    throw e
  }
}

/** The daemon's hello answer when its socket is live, else undefined. Never throws. */
export async function probeDaemon(
  home: string,
  client: IpcClientKind = 'cli',
): Promise<HelloResult | undefined> {
  try {
    const { ipc, hello } = await connectDaemon(home, client, 1500)
    ipc.close()
    return hello
  } catch {
    return undefined
  }
}

export async function waitForDaemon(home: string, timeoutMs: number): Promise<HelloResult | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hello = await probeDaemon(home)
    if (hello) return hello
    if (Date.now() >= deadline) return undefined
    await sleep(100)
  }
}

export function isJoined(home: string): boolean {
  return existsSync(homePaths(home).config)
}

export function readDaemonPid(home: string): number | undefined {
  try {
    const raw = readFileSync(homePaths(home).pidFile, 'utf8').trim()
    const pid = raw.startsWith('{')
      ? Number((JSON.parse(raw) as { pid?: unknown }).pid)
      : Number.parseInt(raw, 10)
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

export function commandLineOf(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim()
  } catch {
    return ''
  }
}

/** daemon.out also receives the daemon's stderr log lines; keep one previous generation. */
function rotateIfLarge(path: string, maxBytes = 5 * 1024 * 1024): void {
  try {
    if (statSync(path).size > maxBytes) renameSync(path, `${path}.1`)
  } catch {}
}

function tail(path: string, chars = 2000): string {
  try {
    // daemon.out only collects startup crashes, so it stays small enough to read whole.
    if (statSync(path).size > 4 * 1024 * 1024) return ''
    return readFileSync(path, 'utf8').slice(-chars).trim()
  } catch {
    return ''
  }
}

export interface DaemonStartOptions {
  /** How to run this CLI again; defaults to selfLaunch(). */
  launch?: LaunchSpec
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

export interface DaemonStartResult {
  /** 'running': it was already up (or another process started it meanwhile). */
  status: 'running' | 'started'
  pid?: number
  hello: HelloResult
}

/**
 * Starts `officemates daemon run` detached (own session, output appended to logs/daemon.out) unless the
 * socket is already live. A lock file makes concurrent starters (several MCP servers launching at once)
 * converge on one daemon.
 */
export async function startDaemonDetached(
  home: string,
  opts: DaemonStartOptions = {},
): Promise<DaemonStartResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const env = opts.env ?? process.env
  const paths = homePaths(home)
  const running = await probeDaemon(home)
  if (running) return { status: 'running', hello: running }

  // Not paths.lockFile: the daemon holds that one for its whole life.
  const lock = await acquireLock(join(paths.runDir, 'daemon-start.lock'), { timeoutMs, staleMs: 30_000 })
  if (!lock) {
    const hello = await waitForDaemon(home, 2_000)
    if (hello) return { status: 'running', hello }
    throw new Error('another process is starting the daemon and it did not come up in time')
  }
  try {
    const again = await probeDaemon(home)
    if (again) return { status: 'running', hello: again }
    mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 })
    const outPath = join(paths.logsDir, DAEMON_OUT_LOG)
    rotateIfLarge(outPath)
    const out = openSync(outPath, 'a', 0o600)
    const launch = opts.launch ?? selfLaunch(env)
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(launch.command, [...launch.args, 'daemon', 'run'], {
        detached: true,
        stdio: ['ignore', out, out],
        cwd: home,
        env: { ...withoutSessionEnv(env), OFFICEMATES_HOME: home },
      })
    } finally {
      closeSync(out)
    }
    child.unref()
    let exitNote: string | undefined
    child.once('exit', (code, signal) => {
      exitNote = signal ? `signal ${signal}` : `exit code ${code}`
    })
    child.once('error', (e) => {
      exitNote = e.message
    })
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hello = await probeDaemon(home)
      if (hello) return { status: 'started', ...(child.pid ? { pid: child.pid } : {}), hello }
      if (exitNote) break
      await sleep(100)
    }
    const log = tail(outPath)
    if (exitNote) throw new Error(`the daemon stopped during startup (${exitNote})${log ? `:\n${log}` : ''}`)
    throw new Error(
      `the daemon did not open its socket within ${Math.round(timeoutMs / 1000)} s${log ? `:\n${log}` : ''}`,
    )
  } finally {
    lock.release()
  }
}

/**
 * What the MCP server does when the socket is not live: run `officemates daemon start` from the same
 * bundle (it holds the start lock and spawns the detached daemon), then probe again.
 */
export async function autostartDaemon(
  home: string,
  opts: { launch?: LaunchSpec; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<HelloResult | undefined> {
  const env = opts.env ?? process.env
  const launch = opts.launch ?? selfLaunch(env)
  const timeoutMs = opts.timeoutMs ?? 20_000
  await new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const child = spawn(launch.command, [...launch.args, 'daemon', 'start', '--quiet'], {
      stdio: 'ignore',
      env: { ...env, OFFICEMATES_HOME: home },
    })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish()
    }, timeoutMs)
    timer.unref()
    child.once('exit', finish)
    child.once('error', finish)
  })
  return probeDaemon(home)
}

export type StopOutcome = 'stopped' | 'not-running' | 'still-running'

export async function stopDaemon(home: string, timeoutMs = 5_000): Promise<StopOutcome> {
  let asked = false
  try {
    const { ipc } = await connectDaemon(home, 'cli', 1500)
    try {
      await ipc.call('shutdown', {}, 3_000)
    } catch {
      // The daemon may close the socket before answering; liveness below decides.
    } finally {
      ipc.close()
    }
    asked = true
  } catch {}
  const pid = readDaemonPid(home)
  if (!asked) {
    // The socket is dead; only signal the pid file's process if it still looks like our daemon
    // (pids get reused).
    if (!pid || !pidAlive(pid) || !commandLineOf(pid).includes('daemon')) return 'not-running'
    try {
      process.kill(pid, 'SIGTERM')
    } catch (e) {
      throw new Error(`could not signal the daemon (pid ${pid}): ${errorMessage(e)}`)
    }
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const live = await probeDaemon(home)
    if (!live && !(pid && pidAlive(pid))) return 'stopped'
    await sleep(100)
  }
  return 'still-running'
}
