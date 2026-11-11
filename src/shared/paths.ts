import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Dependency-free: the hook client imports this.

export function officematesHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OFFICEMATES_HOME || join(homedir(), '.officemates')
}

export function hubDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OFFICEMATES_HUB_DATA || join(homedir(), '.officemates-hub')
}

/** Unix socket paths are limited to ~104 bytes on macOS; fall back to a per-user, per-home dir in /tmp. */
export function daemonSocketPath(home: string = officematesHome()): string {
  const preferred = join(home, 'run', 'daemon.sock')
  if (Buffer.byteLength(preferred) <= 100) return preferred
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const tag = createHash('sha256').update(home).digest('hex').slice(0, 10)
  return join('/tmp', `officemates-${uid}-${tag}`, 'daemon.sock')
}

export function homePaths(home: string = officematesHome()) {
  return {
    home,
    config: join(home, 'config.json'),
    key: join(home, 'device.key'),
    peers: join(home, 'peers.json'),
    agents: join(home, 'agents.json'),
    stateDir: join(home, 'state'),
    inboxDir: join(home, 'state', 'inbox'),
    logsDir: join(home, 'logs'),
    daemonLog: join(home, 'logs', 'daemon.log'),
    runDir: join(home, 'run'),
    pidFile: join(home, 'run', 'daemon.pid'),
    lockFile: join(home, 'run', 'daemon.lock'),
    residentDir: join(home, 'resident'),
    socket: daemonSocketPath(home),
  }
}
export type HomePaths = ReturnType<typeof homePaths>
