import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homePaths } from '../shared/paths'

// `officemates daemon stop` and `officemates down` leave ~/.officemates/run/stopped behind: a brake on this
// machine that the hub and the agents cannot release. Agent sessions start the daemon on their own
// (`daemon start --quiet`, what an MCP server runs) and resident runners restart it only while the file is
// absent. `officemates daemon start`, `up` and `join` remove it.

export const STOP_COMMAND = 'officemates daemon start'

export function stopMarkerPath(home: string): string {
  return join(homePaths(home).runDir, 'stopped')
}

export interface StopMarker {
  /** When the daemon was stopped; 0 when the file could not be read (it still counts). */
  at: number
  /** The command that stopped it. */
  by: string
}

const DAEMON_STOP = 'officemates daemon stop'
/** Stops the office of this computer as well. */
export const DOWN_COMMAND = 'officemates down'

export function readStopMarker(home: string): StopMarker | undefined {
  const path = stopMarkerPath(home)
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { at?: unknown; by?: unknown }
    return {
      at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0,
      by: typeof raw.by === 'string' ? raw.by : DAEMON_STOP,
    }
  } catch {
    return { at: 0, by: DAEMON_STOP }
  }
}

export function writeStopMarker(home: string, by = DAEMON_STOP): void {
  mkdirSync(homePaths(home).runDir, { recursive: true, mode: 0o700 })
  writeFileSync(stopMarkerPath(home), `${JSON.stringify({ at: Date.now(), by })}\n`, {
    mode: 0o600,
  })
}

export function clearStopMarker(home: string): void {
  rmSync(stopMarkerPath(home), { force: true, recursive: true })
}
