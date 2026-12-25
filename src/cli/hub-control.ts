import { randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { DEFAULTS } from '../shared/limits'
import { pidAlive } from '../shared/process'
import { type BackgroundResult, commandLineOf, startInBackground, waitFor } from './background'
import { type HubRunState, hubDataExists, readHubState } from './hub-state'
import { CliError, out, style, tildify } from './ui'

// The hub of this computer as a background process: whether it answers, starting it and stopping it.

export const HUB_LOG = 'hub.log'
const START_TIMEOUT_MS = 20_000
const STOP_TIMEOUT_MS = 10_000
/** How many ports after the wanted one are tried before the system picks one. */
const PORTS_TRIED = 10

export interface LiveHub {
  hubId: string
  state: HubRunState
}

const SessionAnswerSchema = z.object({ hub: z.object({ id: z.string() }) })

/** The id of the hub that answers at `url`, whoever runs it. Never throws. */
export async function hubIdAt(url: string, timeoutMs = 1500): Promise<string | undefined> {
  try {
    const res = await fetch(new URL('/api/session', url), { signal: AbortSignal.timeout(timeoutMs) })
    const parsed = SessionAnswerSchema.safeParse(await res.json())
    return parsed.success ? parsed.data.hub.id : undefined
  } catch {
    return undefined
  }
}

/** The hub that runs on this data directory, when it answers. Another program on its old port does not count. */
export async function probeHub(dataDir: string): Promise<LiveHub | undefined> {
  const state = readHubState(dataDir)
  if (!state) return undefined
  const hubId = await hubIdAt(state.url)
  if (!hubId) return undefined
  // Older versions did not record the id; then the recorded process must at least be there.
  const ours = state.hubId ? state.hubId === hubId : pidAlive(state.pid)
  return ours ? { hubId, state } : undefined
}

/** The id of the office kept in this data directory, running or not. */
export async function officeIdIn(dataDir: string): Promise<string | undefined> {
  if (!hubDataExists(dataDir)) return undefined
  const { HubDb } = await import('../hub/db')
  const db = HubDb.open(dataDir, { create: false })
  try {
    return db.getMeta('hub_id')
  } finally {
    db.close()
  }
}

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port, timeout: 500 })
    const finish = (taken: boolean) => {
      socket.destroy()
      resolve(taken)
    }
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Whether a program on this computer listens on the port. Asking both loopback addresses matters: a server
 * on all IPv6 addresses does not stop the hub from binding 127.0.0.1, but it gets the browser's
 * `localhost` requests.
 */
async function portTaken(port: number): Promise<boolean> {
  const answers = await Promise.all(['127.0.0.1', '::1'].map((host) => accepts(host, port)))
  return answers.includes(true)
}

/** The wanted port, or the next free one when another program has it (0: the system picks one). */
export async function freePort(wanted: number): Promise<number> {
  for (let port = wanted; port > 0 && port < wanted + PORTS_TRIED && port <= 65_535; port++) {
    if (!(await portTaken(port))) return port
  }
  return 0
}

export interface HubStartOptions {
  port: number
  /** How the hub ran last time: it comes back at the same address. */
  saved?: HubRunState
}

const backgroundArgs = (start: string): string[] => ['--background', start]

/** Starts the hub on this data directory in the background, unless it already runs. */
export function startHubDetached(dataDir: string, opts: HubStartOptions): Promise<BackgroundResult<LiveHub>> {
  const { saved } = opts
  return startInBackground({
    what: 'the office',
    args: [
      ...['hub', ...backgroundArgs(randomBytes(6).toString('hex')), '--data-dir', dataDir],
      ...['--port', String(opts.port), '--host', saved?.host ?? DEFAULTS.HUB_HOST],
      ...(saved?.publicUrl ? ['--public-url', saved.publicUrl] : []),
    ],
    probe: () => probeHub(dataDir),
    lockPath: join(dataDir, 'hub-start.lock'),
    logPath: join(dataDir, HUB_LOG),
    cwd: dataDir,
    env: process.env,
    timeoutMs: START_TIMEOUT_MS,
  })
}

/**
 * The process that last ran a hub on this data directory, while it lives. It may not answer (yet). After a
 * reboot the recorded pid can belong to any other program, so its command line has to look like a hub.
 */
export function recordedHubProcess(dataDir: string): HubRunState | undefined {
  const state = readHubState(dataDir)
  if (!state || !pidAlive(state.pid)) return undefined
  const command = commandLineOf(state.pid)
  const isHub = state.background
    ? command.includes(backgroundArgs(state.background).join(' '))
    : /\shub(\s|$)/.test(command)
  return isHub ? state : undefined
}

/** How to start the office of this computer again. A service is started by whoever set it up. */
export function startHint(state: HubRunState | undefined): string {
  const service = state && !state.background ? '. If it ran as a service, start that again instead' : ''
  return `Start it: officemates up${service}`
}

/** For commands that work on the data of an office: says where it can be when it is not here. */
export function requireOffice(dataDir: string): void {
  if (hubDataExists(dataDir)) return
  throw new CliError(
    `there is no office in ${tildify(dataDir)}`,
    1,
    'Run this on the computer the office runs on, as the user it runs as. If that is a user of its own, as\n' +
      'with a service: sudo -iu <user> officemates ... If you have no office yet: officemates up',
  )
}

/** The first line of commands whose codes and links are of no use while the office does not run. */
export async function sayIfStopped(dataDir: string): Promise<void> {
  if (await probeHub(dataDir)) return
  out(style.yellow(`The office is not running. ${startHint(readHubState(dataDir))}`))
  out()
}

/**
 * 'foreground': somebody runs it in a terminal or as a service, so it is theirs to stop. 'unknown': it
 * answers, but which process it is cannot be told.
 */
export type HubStopOutcome = 'stopped' | 'not-running' | 'foreground' | 'still-running' | 'unknown'

export async function stopHub(dataDir: string, timeoutMs = STOP_TIMEOUT_MS): Promise<HubStopOutcome> {
  const hub = recordedHubProcess(dataDir)
  if (!hub) return (await probeHub(dataDir)) ? 'unknown' : 'not-running'
  if (!hub.background) return 'foreground'
  process.kill(hub.pid, 'SIGTERM')
  const gone = await waitFor(async () => (pidAlive(hub.pid) ? undefined : true), timeoutMs)
  return gone ? 'stopped' : 'still-running'
}
