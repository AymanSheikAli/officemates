import { existsSync } from 'node:fs'
import { readJsonFile, writeJsonAtomic } from '../shared/config'
import type { Logger } from '../shared/log'
import type { Origin, TurnSnapshot } from './turns'

// state/turns.json: which turns colleagues started or steered, per agent, and whether the conversation holds
// colleague text. A daemon restart under a running session (`officemates daemon stop`, an upgrade, a crash)
// must not switch the gate off for a turn that is still going. Entries expire after 12 hours; prompt ids
// are unique, so stale ones never match.

export const TURN_STATE_TTL_MS = 12 * 60 * 60_000

interface Entry {
  sessionId?: string
  savedAt: number
  snap: TurnSnapshot
}

interface FileShape {
  version: 1
  agents: Record<string, Entry>
}

const ORIGINS = new Set<Origin>(['user', 'peer', 'operator', 'none'])
const str = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function influenceOf(v: unknown): TurnSnapshot['lastInfluence'] {
  if (!v || typeof v !== 'object') return undefined
  const r = v as Record<string, unknown>
  return str(r.messageId) && str(r.label) ? { messageId: r.messageId, label: r.label } : undefined
}

/** Parses one persisted snapshot defensively: a damaged file loses entries, never crashes the daemon. */
function parseSnap(v: unknown): TurnSnapshot | undefined {
  if (!v || typeof v !== 'object') return undefined
  const r = v as Record<string, unknown>
  const snap: TurnSnapshot = { influencedSinceUser: r.influencedSinceUser === true, turns: [], subagents: [] }
  if (r.conversation === true) snap.conversation = true
  if (str(r.taint, 400)) snap.taint = r.taint
  const last = influenceOf(r.lastInfluence)
  if (last) snap.lastInfluence = last
  for (const t of Array.isArray(r.turns) ? r.turns.slice(0, 128) : []) {
    const x = t as Record<string, unknown>
    if (!x || !str(x.promptId) || !num(x.startedAt) || !ORIGINS.has(x.origin as Origin)) continue
    const row: TurnSnapshot['turns'][number] = {
      promptId: x.promptId,
      origin: x.origin as Origin,
      startedAt: x.startedAt,
    }
    if (str(x.triggeredBy)) row.triggeredBy = x.triggeredBy
    if (str(x.triggeredByLabel)) row.triggeredByLabel = x.triggeredByLabel
    if (str(x.taint, 400)) row.taint = x.taint
    snap.turns.push(row)
  }
  for (const s of Array.isArray(r.subagents) ? r.subagents.slice(0, 128) : []) {
    const x = s as Record<string, unknown>
    if (!x || !str(x.id) || !num(x.at)) continue
    const inf = influenceOf(x.influence)
    snap.subagents.push(inf ? { id: x.id, at: x.at, influence: inf } : { id: x.id, at: x.at })
  }
  return snap
}

export class TurnStore {
  private agents = new Map<string, Entry>()

  constructor(
    private readonly file: string,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = TURN_STATE_TTL_MS,
  ) {}

  load(): void {
    this.agents.clear()
    if (!existsSync(this.file)) return
    try {
      const raw = readJsonFile(this.file) as Partial<FileShape>
      for (const [agentId, e] of Object.entries(raw.agents ?? {})) {
        const snap = parseSnap((e as Partial<Entry>)?.snap)
        const savedAt = (e as Partial<Entry>)?.savedAt
        if (!snap || !num(savedAt) || this.now() - savedAt > this.ttlMs) continue
        const entry: Entry = { savedAt, snap }
        const sid = (e as Partial<Entry>).sessionId
        if (str(sid, 100)) entry.sessionId = sid
        this.agents.set(agentId, entry)
      }
    } catch (e) {
      this.log.warn('turns.json is unreadable; starting without remembered colleague turns', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  get(agentId: string): Entry | undefined {
    const e = this.agents.get(agentId)
    if (e && this.now() - e.savedAt > this.ttlMs) {
      this.agents.delete(agentId)
      return undefined
    }
    return e
  }

  save(agentId: string, sessionId: string | undefined, snap: TurnSnapshot): void {
    const empty =
      !snap.influencedSinceUser &&
      !snap.conversation &&
      !snap.taint &&
      snap.turns.length === 0 &&
      snap.subagents.length === 0
    if (empty && !this.agents.has(agentId)) return
    if (empty) this.agents.delete(agentId)
    else {
      const entry: Entry = { savedAt: this.now(), snap }
      if (sessionId) entry.sessionId = sessionId
      this.agents.set(agentId, entry)
    }
    for (const [id, e] of this.agents) if (this.now() - e.savedAt > this.ttlMs) this.agents.delete(id)
    try {
      writeJsonAtomic(this.file, { version: 1, agents: Object.fromEntries(this.agents) } satisfies FileShape)
    } catch (e) {
      this.log.warn('cannot write turns.json', { error: e instanceof Error ? e.message : String(e) })
    }
  }
}
