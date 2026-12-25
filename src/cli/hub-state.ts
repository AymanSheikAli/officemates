import { existsSync, readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../shared/config'
import { isLoopbackHost } from '../shared/hosts'

// `officemates hub` records where it listens so `invite`, `hub login-link` and `hub sign-out-all` (which
// work on the data directory directly) can print links and join commands with the right address, and so
// `up` and `down` find the hub again.

export const HUB_STATE_FILE = 'cli-hub.json'

export interface HubRunState {
  url: string
  port: number
  host: string
  publicUrl?: string
  /** Started with --insecure. */
  insecure?: boolean
  pid: number
  startedAt: number
  /** Absent in files written before 0.2, like the next two. */
  hubId?: string
  version?: string
  /**
   * Set when `officemates up` started it, which may also stop and restart it: a random name for this start.
   * It is in the arguments of the process too, so a program that got the pid later is not taken for the hub.
   */
  background?: string
}

export function writeHubState(dataDir: string, state: HubRunState): void {
  try {
    writeJsonAtomic(join(dataDir, HUB_STATE_FILE), state)
  } catch {}
}

export function readHubState(dataDir: string): HubRunState | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, HUB_STATE_FILE), 'utf8')) as Partial<HubRunState>
    if (typeof raw.url === 'string' && typeof raw.port === 'number' && typeof raw.host === 'string') {
      return raw as HubRunState
    }
  } catch {}
  return undefined
}

export function hubDataExists(dataDir: string): boolean {
  return existsSync(dataDir) && existsSync(join(dataDir, 'hub.db'))
}

/** Whether only this computer can reach the hub. */
export function isLocalOnly(state: HubRunState): boolean {
  return isLoopbackHost(state.host) && !state.publicUrl
}

function firstLanAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address
    }
  }
  return undefined
}

export interface HubAddress {
  /** URL other machines should use. */
  url: string
  /** The hub only listens on loopback: other machines cannot reach it as configured. */
  localOnly: boolean
}

/** Best address to put into join commands: --url, then the public URL, then a LAN address. */
export function hubAddressForInvites(state: HubRunState | undefined, override?: string): HubAddress {
  if (override) return { url: override.replace(/\/+$/, ''), localOnly: false }
  if (!state) return { url: 'http://localhost:7777', localOnly: true }
  if (state.publicUrl) return { url: state.publicUrl.replace(/\/+$/, ''), localOnly: false }
  const anyHost = state.host === '0.0.0.0' || state.host === '::' || state.host === ''
  if (anyHost) {
    const lan = firstLanAddress()
    return { url: `http://${lan ?? 'localhost'}:${state.port}`, localOnly: !lan }
  }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(state.host)
  if (loopback) return { url: `http://localhost:${state.port}`, localOnly: true }
  const host = state.host.includes(':') ? `[${state.host}]` : state.host
  return { url: `http://${host}:${state.port}`, localOnly: false }
}

/**
 * Base URL for sign-in links: the public URL, else the hub machine itself (localhost), else the one
 * address the hub listens on.
 */
export function hubLoginBase(state: HubRunState | undefined, override?: string): string {
  if (override) return override.replace(/\/+$/, '')
  if (state?.publicUrl) return state.publicUrl.replace(/\/+$/, '')
  const port = state?.port ?? 7777
  const host = state?.host ?? '127.0.0.1'
  const local =
    ['0.0.0.0', '::', '', '127.0.0.1', 'localhost', '::1'].includes(host) || host.startsWith('127.')
  if (local) return `http://localhost:${port}`
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`
}
