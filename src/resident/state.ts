import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../shared/config'
import { homePaths } from '../shared/paths'

// Per-resident files under ~/.officemates/resident/<name>/: state.json (session id for --resume, the
// agent id, what `officemates status` shows), the generated mcp.json/settings.json and the writer lock.

export interface ResidentState {
  version: 1
  name: string
  /** Claude Code session this resident keeps resuming. */
  sessionId: string
  /** A transcript exists for sessionId (at least one turn finished), so --resume works. */
  resumable: boolean
  agentId?: string
  handle?: string
  cwd?: string
  role?: string
  pid?: number
  claudePid?: number
  /** From the init event: 'none' means the claude.ai login, otherwise an API key source. */
  apiKeySource?: string
  model?: string
  startedAt?: number
  lastResultAt?: number
  turns: number
  costUsd: number
  updatedAt: number
}

export function residentDir(home: string, name: string): string {
  return join(homePaths(home).residentDir, name)
}

export function residentFiles(dir: string) {
  return {
    state: join(dir, 'state.json'),
    mcp: join(dir, 'mcp.json'),
    settings: join(dir, 'settings.json'),
    lock: join(dir, 'lock'),
    log: join(dir, 'resident.log'),
  }
}

export function readResidentState(dir: string): ResidentState | undefined {
  try {
    const s = JSON.parse(readFileSync(residentFiles(dir).state, 'utf8')) as ResidentState
    return s.version === 1 && typeof s.sessionId === 'string' ? s : undefined
  } catch {
    return undefined
  }
}

export function writeResidentState(dir: string, state: ResidentState): void {
  writeJsonAtomic(residentFiles(dir).state, { ...state, updatedAt: Date.now() })
}

export function listResidentStates(home: string): ResidentState[] {
  const root = homePaths(home).residentDir
  if (!existsSync(root)) return []
  const out: ResidentState[] = []
  for (const name of readdirSync(root)) {
    const s = readResidentState(join(root, name))
    if (s) out.push(s)
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}
