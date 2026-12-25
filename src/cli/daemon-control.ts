import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { errorMessage } from '../shared/errors'
import type { HelloParams, HelloResult } from '../shared/ipc'
import { IpcClient } from '../shared/ipc-client'
import { homePaths } from '../shared/paths'
import { pidAlive } from '../shared/process'
import { VERSION } from '../shared/version'
import { commandLineOf, sleep, startInBackground } from './background'
import { type LaunchSpec, selfLaunch } from './self'

export type IpcClientKind = HelloParams['client']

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

/** Starts `officemates daemon run` in the background (output in logs/daemon.out) unless its socket is live. */
export async function startDaemonDetached(
  home: string,
  opts: DaemonStartOptions = {},
): Promise<DaemonStartResult> {
  const paths = homePaths(home)
  const { status, pid, answer } = await startInBackground({
    what: 'the daemon',
    args: ['daemon', 'run'],
    probe: () => probeDaemon(home),
    // Not paths.lockFile: the daemon holds that one for its whole life.
    lockPath: join(paths.runDir, 'daemon-start.lock'),
    logPath: join(paths.logsDir, DAEMON_OUT_LOG),
    cwd: home,
    env: { ...(opts.env ?? process.env), OFFICEMATES_HOME: home },
    timeoutMs: opts.timeoutMs ?? 15_000,
    ...(opts.launch ? { launch: opts.launch } : {}),
  })
  return { status, ...(pid ? { pid } : {}), hello: answer }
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

/**
 * Stops the daemon and starts it again, so that it reads config.json anew. Agent sessions that are connected
 * reconnect on their own.
 */
export async function restartDaemon(home: string): Promise<DaemonStartResult> {
  if ((await stopDaemon(home)) === 'still-running') throw new Error('the running daemon did not stop')
  return startDaemonDetached(home)
}
