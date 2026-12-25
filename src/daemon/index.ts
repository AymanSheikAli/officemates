import { IpcCallError, IpcClient } from '../shared/ipc-client'
import { createLogger, type Logger } from '../shared/log'
import { homePaths } from '../shared/paths'
import { systemProcessSource } from '../shared/process'
import { VERSION } from '../shared/version'
import { DaemonCore, type DaemonDeps, type DaemonTunables, DEFAULT_TUNABLES, defaultDeps } from './core'
import { createDispatch } from './dispatch'
import { loadIdentity } from './identity'
import { IpcServer } from './ipc-server'

export type { DaemonDeps, DaemonTunables } from './core'
export { DaemonCore, DEFAULT_TUNABLES } from './core'

export interface StartDaemonOptions {
  /** Machine home (~/.officemates or OFFICEMATES_HOME). */
  home: string
  logger?: Logger
}

export interface DaemonHandle {
  socketPath: string
  deviceId: string
  close(): Promise<void>
  /** Internal state (DaemonCore), exposed for tests and the CLI's status view. */
  core: unknown
}

/** Test and embedding hooks; not part of the public contract. */
export interface DaemonInternals {
  deps?: Partial<DaemonDeps>
  tunables?: Partial<DaemonTunables>
}

/**
 * Runs the machine daemon in this process: loads config.json and device.key, listens on the private
 * Unix socket and keeps the hub connection. Throws if the machine has not joined a hub or another
 * daemon already serves this home.
 */
export async function startDaemon(opts: StartDaemonOptions & DaemonInternals): Promise<DaemonHandle> {
  const paths = homePaths(opts.home)
  const log = opts.logger ?? createLogger('daemon', { file: paths.daemonLog })
  const identity = loadIdentity(paths, log)
  const deps: DaemonDeps = { ...defaultDeps(systemProcessSource()), ...opts.deps }
  const tunables: DaemonTunables = { ...DEFAULT_TUNABLES, ...opts.tunables }
  const core = new DaemonCore(paths, identity, log, deps, tunables)
  let stop: (() => Promise<void>) | undefined
  const ipc = new IpcServer({
    socketPath: paths.socket,
    lockFile: paths.lockFile,
    pidFile: paths.pidFile,
    log: log.child('ipc'),
    dispatch: createDispatch(core, () => {
      // Answer the shutdown request first, then stop.
      setImmediate(() => void stop?.())
    }),
    onClose: (conn) => core.onConnClosed(conn),
  })
  await ipc.listen()
  try {
    core.start()
  } catch (e) {
    await ipc.close()
    throw e
  }
  log.info('daemon started', { version: VERSION, deviceId: identity.deviceId, socket: paths.socket })
  let closing: Promise<void> | undefined
  stop = () => {
    closing ??= (async () => {
      await core.close()
      await ipc.close()
      log.info('daemon stopped')
    })()
    return closing
  }
  return { socketPath: paths.socket, deviceId: identity.deviceId, close: stop, core }
}

/** True when a daemon answers `hello` on this home's socket. */
export async function isDaemonAlive(home: string, timeoutMs = 1500): Promise<boolean> {
  let client: IpcClient | undefined
  try {
    client = await IpcClient.connect(homePaths(home).socket, timeoutMs)
    await client.call('hello', { client: 'cli', version: VERSION }, timeoutMs)
    return true
  } catch (e) {
    if (e instanceof IpcCallError) return false
    return false
  } finally {
    client?.close()
  }
}
