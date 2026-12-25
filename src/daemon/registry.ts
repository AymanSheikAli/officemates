import { existsSync } from 'node:fs'
import { readJsonFile, writeJsonAtomic } from '../shared/config'
import { ID_PATTERNS, newAgentId } from '../shared/ids'
import type { Logger } from '../shared/log'
import type { Activity, AgentStatus, Level, Vendor } from '../shared/protocol'
import type { IpcConn } from './ipc-server'
import { OperatorChat } from './operator-chat'
import { TurnTracker } from './turns'

// Local agents. An agent is one agent runtime (a claude process), keyed by its pid plus process start
// time; session_id is a mutable attribute that /clear and resume change. Agent ids are stable across
// sessions: agents.json maps vendor|realpath(dir)|name to an id, so a desk and an inbox survive restarts.
// The name in the key is the one resolved from the folder; the hub may show the agent under another one
// (api-2 when a different folder already is 'api'), which is kept beside it and never changes the key.

export interface RunningTool {
  activity: Activity | null
  /** Names the exact call (callKey), where the office may be asked about it. */
  call?: string
}

export interface LocalAgent {
  agentId: string
  name: string
  vendor: Vendor
  mode: 'interactive' | 'resident'
  role?: string
  cwd: string
  projectRoot: string
  project: string
  model?: string
  /** Has an MCP server (can call tools). Hook-only sessions are status-only agents. */
  tools: boolean
  /** Level requested by the project's .officemates.json (a further local cap). */
  projectLevel?: Level
  runtimePid?: number
  runtimeStart?: string
  sessionId?: string
  online: boolean
  /** The hub has accepted an upsert since the last (re)connect. */
  upserted: boolean
  /** IPC connections that registered the agent (MCP servers, resident runners). */
  owners: Set<IpcConn>
  graceTimer?: NodeJS.Timeout
  status: AgentStatus
  /** Note set with the status tool; survives state changes until cleared. */
  note?: string
  /** Short-lived note (e.g. 'error' after StopFailure); cleared by the next turn. */
  transientNote?: string
  /** Inside a turn (UserPromptSubmit seen, final Stop not yet). The idle listener only wakes idle agents. */
  busy: boolean
  /** PostToolBatch hooks reach us for this session; PostToolUse then stops injecting. */
  supportsBatch: boolean
  /** Tool calls between their PreToolUse and PostToolUse, by tool_use_id, newest last. */
  runningTools: Map<string, RunningTool>
  turns: TurnTracker
  /** What it still owes the operator. */
  operatorChat: OperatorChat
  lastHookAt: number
  /** The idle fuse tripped: no more automatic wakes until the user prompts again. */
  fused: boolean
  /**
   * Started from inside another agent's colleague-steered (or resident) turn: this session acts on that
   * colleague's behalf, so all of its turns are gated. Holds the parent agent id.
   */
  nestedUnder?: string
}

interface StableEntry {
  agentId: string
  /** The name the hub last gave the agent. */
  name: string
  /** The name resolved from the folder (before any -N suffix): what sessions look the entry up by. */
  base?: string
  vendor: Vendor
  dir: string
  lastSeenAt: number
  mode?: 'interactive' | 'resident'
}

/** api-2 -> api: how entries written before `base` existed are matched. */
function withoutSuffix(name: string): string {
  return name.replace(/-\d+$/, '')
}

interface AgentsFile {
  version: 1
  agents: Record<string, StableEntry>
}

export function stableKey(vendor: string, dir: string, name: string): string {
  return `${vendor}|${dir}|${name}`
}

export function runtimeKey(pid: number, start: string | undefined): string {
  return `${pid}@${start ?? '?'}`
}

export class AgentRegistry {
  private readonly agents = new Map<string, LocalAgent>()
  private readonly byRuntime = new Map<string, string>()
  private readonly bySession = new Map<string, string>()
  private stable: Record<string, StableEntry> = {}

  constructor(
    private readonly file: string,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = readJsonFile(this.file) as Partial<AgentsFile>
      for (const [key, e] of Object.entries(raw.agents ?? {})) {
        if (
          e &&
          typeof e.agentId === 'string' &&
          ID_PATTERNS.agent.test(e.agentId) &&
          typeof e.name === 'string'
        ) {
          this.stable[key] = e
        }
      }
    } catch (e) {
      this.log.warn('agents.json is unreadable; agent ids will be re-created', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  get(agentId: string): LocalAgent | undefined {
    return this.agents.get(agentId)
  }

  all(): LocalAgent[] {
    return [...this.agents.values()]
  }

  live(): LocalAgent[] {
    return this.all().filter((a) => a.online)
  }

  /** Every agent id that belongs to this machine (live this run or remembered in agents.json). */
  isLocalId(agentId: string): boolean {
    return this.agents.has(agentId) || Object.values(this.stable).some((e) => e.agentId === agentId)
  }

  stableEntry(agentId: string): StableEntry | undefined {
    return Object.values(this.stable).find((e) => e.agentId === agentId)
  }

  /**
   * The id and last name for a session of `vendor` in `dir` whose folder resolves to `base`: the remembered
   * entry when no live agent holds it (the most recently used first), else a new entry. A second live
   * session in the same folder gets its own entry, kept for the next time two run at once. A session that
   * registers again names the id it had (`previousId`), so that two of them never swap theirs.
   */
  claimStable(
    vendor: Vendor,
    dir: string,
    base: string,
    isLive: (agentId: string) => boolean,
    previousId?: string,
  ): { agentId: string; name: string } {
    const primary = stableKey(vendor, dir, base)
    const matches = Object.entries(this.stable)
      .filter(
        ([, e]) =>
          e.vendor === vendor &&
          e.dir === dir &&
          (e.base !== undefined ? e.base === base : e.name === base || withoutSuffix(e.name) === base),
      )
      .sort(
        ([ka, a], [kb, b]) =>
          Number(b.agentId === previousId) - Number(a.agentId === previousId) ||
          Number(kb === primary) - Number(ka === primary) ||
          b.lastSeenAt - a.lastSeenAt,
      )
    const now = this.now()
    for (const [, e] of matches) {
      if (isLive(e.agentId)) continue
      e.lastSeenAt = now
      e.base = base
      this.save()
      return { agentId: e.agentId, name: e.name }
    }
    let key = primary
    for (let i = 2; this.stable[key]; i++) key = `${primary}#${i}`
    const agentId = newAgentId()
    this.stable[key] = { agentId, name: base, base, vendor, dir, lastSeenAt: now }
    this.save()
    return { agentId, name: base }
  }

  /** The id for vendor|dir|name, created on first use. */
  stableId(vendor: Vendor, dir: string, name: string): string {
    return this.claimStable(vendor, dir, name, () => false).agentId
  }

  /** Remembers whether an id belongs to a resident, so a daemon restart re-adopts it as one. */
  noteMode(agentId: string, mode: 'interactive' | 'resident'): void {
    for (const e of Object.values(this.stable)) {
      if (e.agentId !== agentId || (e.mode ?? 'interactive') === mode) continue
      e.mode = mode
      this.save()
    }
  }

  /**
   * The hub named the agent differently (a clash with another agent of this machine). The entry keeps its
   * key, so the next session in the folder finds the same id, and remembers the name to ask for again.
   */
  renameStable(agentId: string, name: string): void {
    for (const e of Object.values(this.stable)) {
      if (e.agentId !== agentId || e.name === name) continue
      e.base ??= withoutSuffix(e.name)
      e.name = name
      this.save()
      return
    }
  }

  liveNames(exceptId?: string): Set<string> {
    const names = new Set<string>()
    for (const a of this.agents.values()) if (a.online && a.agentId !== exceptId) names.add(a.name)
    return names
  }

  findBySession(sessionId: string | undefined): LocalAgent | undefined {
    if (!sessionId) return undefined
    const id = this.bySession.get(sessionId)
    return id ? this.agents.get(id) : undefined
  }

  findByRuntime(pid: number | undefined, start?: string): LocalAgent | undefined {
    if (pid === undefined || pid <= 1) return undefined
    const exact = this.byRuntime.get(runtimeKey(pid, start))
    if (exact) return this.agents.get(exact)
    // Start time unknown on one side: match by pid alone among live agents.
    for (const a of this.agents.values()) {
      if (a.online && a.runtimePid === pid && (start === undefined || a.runtimeStart === undefined)) return a
    }
    return undefined
  }

  add(agent: LocalAgent): void {
    this.agents.set(agent.agentId, agent)
    if (agent.runtimePid !== undefined) this.bindRuntime(agent, agent.runtimePid, agent.runtimeStart)
    if (agent.sessionId) this.bindSession(agent, agent.sessionId)
  }

  bindRuntime(agent: LocalAgent, pid: number, start: string | undefined): void {
    if (agent.runtimePid !== undefined) {
      const old = runtimeKey(agent.runtimePid, agent.runtimeStart)
      if (this.byRuntime.get(old) === agent.agentId) this.byRuntime.delete(old)
    }
    agent.runtimePid = pid
    if (start === undefined) delete agent.runtimeStart
    else agent.runtimeStart = start
    this.byRuntime.set(runtimeKey(pid, start), agent.agentId)
  }

  /** Session ids are authoritative from hooks; returns true when the session changed. */
  bindSession(agent: LocalAgent, sessionId: string): boolean {
    const prev = agent.sessionId
    const owner = this.bySession.get(sessionId)
    if (owner && owner !== agent.agentId) {
      const other = this.agents.get(owner)
      if (other?.sessionId === sessionId) delete other.sessionId
    }
    this.bySession.set(sessionId, agent.agentId)
    agent.sessionId = sessionId
    if (prev && prev !== sessionId && this.bySession.get(prev) === agent.agentId) {
      // Keep the old id for a while: a late hook of the previous conversation still finds the agent.
      setTimeout(() => {
        if (this.bySession.get(prev) === agent.agentId && agent.sessionId !== prev)
          this.bySession.delete(prev)
      }, 60_000).unref()
    }
    return prev !== undefined && prev !== sessionId
  }

  /** Forgets runtime bindings of an agent that went offline (its pid may be reused later). */
  unbindRuntime(agent: LocalAgent): void {
    if (agent.runtimePid !== undefined) {
      const key = runtimeKey(agent.runtimePid, agent.runtimeStart)
      if (this.byRuntime.get(key) === agent.agentId) this.byRuntime.delete(key)
    }
    if (agent.sessionId && this.bySession.get(agent.sessionId) === agent.agentId)
      this.bySession.delete(agent.sessionId)
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, { version: 1, agents: this.stable } satisfies AgentsFile)
    } catch (e) {
      this.log.warn('cannot write agents.json', { error: e instanceof Error ? e.message : String(e) })
    }
  }
}

export function newLocalAgent(
  fields: {
    agentId: string
    name: string
    vendor: Vendor
    mode: 'interactive' | 'resident'
    cwd: string
    projectRoot: string
    project: string
    tools: boolean
  },
  now: () => number,
): LocalAgent {
  return {
    ...fields,
    online: false,
    upserted: false,
    owners: new Set(),
    status: { state: 'idle', since: now() },
    busy: false,
    supportsBatch: false,
    runningTools: new Map(),
    turns: new TurnTracker(now),
    operatorChat: new OperatorChat(now),
    lastHookAt: 0,
    fused: false,
  }
}
