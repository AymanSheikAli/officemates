import { randomBase32 } from '../shared/ids'
import { findWakeId } from './format'

// Turn origin per agent, keyed by Claude Code's prompt_id (new for every turn, including turns Claude Code
// starts on its own; Codex sends turn_id). A turn is peer-originated when its UserPromptSubmit prompt
// carries the marker of a wake we issued; it becomes peer-influenced when colleagues' messages are
// injected into it. The policy gate only looks at turns that are one of the two, so ordinary user-driven
// work is never touched.
//
// Influence only ever grows within a turn: a replayed UserPromptSubmit for a known prompt_id cannot reset
// it, and turns Claude Code starts by itself (task notifications of background agents) inherit the
// influence of the turns before them instead of counting as the user's. The state that matters for the
// gate is persisted by the daemon (state/turns.json) so a restart does not clear it.

export type Origin = 'user' | 'peer' | 'operator' | 'none'

export interface TurnState {
  promptId: string
  origin: Origin
  peerInfluenced: boolean
  /** First message that originated or influenced the turn, for approval reasons. */
  triggeredBy?: string
  triggeredByLabel?: string
  startedAt: number
  /** Files written while the turn was gated (path -> full content when known). */
  written?: Map<string, string | null>
  /** Private data read outside the project while the turn was gated (see Classification.taint). */
  taint?: string
}

export interface Influence {
  messageId: string
  label: string
}

interface WakeRecord {
  issuedAt: number
  influence: boolean
  first?: Influence
}

/** What the daemon persists per agent so a restart keeps the gate on. */
export interface TurnSnapshot {
  influencedSinceUser: boolean
  lastInfluence?: Influence
  turns: {
    promptId: string
    origin: Origin
    triggeredBy?: string
    triggeredByLabel?: string
    startedAt: number
    taint?: string
  }[]
  subagents: { id: string; at: number; influence?: Influence }[]
}

const MAX_TURNS = 64
const MAX_WAKES = 32
const MAX_SUBAGENTS = 64
const MAX_WRITTEN = 64
const WAKE_TTL_MS = 30 * 60_000

/**
 * Prompts Claude Code writes itself when it starts a turn without the user: background agent and shell
 * completions (`<task-notification>`, sometimes shown escaped as `<\task-notification>`) and hook wake-ups.
 */
const AUTO_PROMPT = /^\s*<\\?(?:task-notification|system-reminder|bash-notification|scheduled-task)\b/

export function isAutoPrompt(prompt: string | undefined): boolean {
  return typeof prompt === 'string' && AUTO_PROMPT.test(prompt)
}

export class TurnTracker {
  private readonly turns = new Map<string, TurnState>()
  private readonly wakes = new Map<string, WakeRecord>()
  /** Subagents (agent_id) started during gated turns: their tool calls stay gated. */
  private readonly subagents = new Map<string, { at: number; influence?: Influence }>()
  current: TurnState | undefined
  /** Consecutive peer-originated turns and Stop continuations without a user prompt (idle fuse). */
  peerChain = 0
  /** True after any influencing delivery since the last user-originated turn. */
  private influencedSinceUser = false
  private lastInfluence: Influence | undefined
  /** Called when gate-relevant state changes (the daemon persists it). */
  onChange: (() => void) | undefined

  constructor(private readonly now: () => number = Date.now) {}

  /** Registers a wake (listener or resident batch) and returns its marker id. */
  issueWake(influence: boolean, first?: Influence): string {
    const id = randomBase32(12)
    const rec: WakeRecord = { issuedAt: this.now(), influence }
    if (first) rec.first = first
    this.wakes.set(id, rec)
    while (this.wakes.size > MAX_WAKES) {
      const oldest = this.wakes.keys().next().value
      if (oldest === undefined) break
      this.wakes.delete(oldest)
    }
    return id
  }

  /**
   * UserPromptSubmit. `resident` treats unmarked prompts as peer-originated: a resident only ever runs
   * because colleagues woke it (and so does an agent session started from a colleague-steered turn).
   */
  startTurn(promptId: string, prompt: string | undefined, opts: { resident?: boolean } = {}): TurnState {
    const now = this.now()
    const wakeId = findWakeId(prompt)
    const wake = wakeId ? this.takeWake(wakeId, now) : undefined
    const known = this.turns.get(promptId)
    if (known) {
      // A replay of a turn we already know: it can gain influence, never lose it.
      if (wake?.influence) this.influence(known, wake.first, 'peer')
      this.current = known
      return known
    }
    let state: TurnState
    if (wake) {
      state = {
        promptId,
        origin: wake.influence ? 'peer' : 'operator',
        peerInfluenced: wake.influence,
        startedAt: now,
      }
      if (wake.first) {
        state.triggeredBy = wake.first.messageId
        state.triggeredByLabel = wake.first.label
      }
      if (wake.influence) {
        this.influencedSinceUser = true
        if (wake.first) this.lastInfluence = wake.first
      }
      this.peerChain++
    } else if (opts.resident) {
      state = { promptId, origin: 'peer', peerInfluenced: true, startedAt: now }
      if (this.lastInfluence) {
        state.triggeredBy = this.lastInfluence.messageId
        state.triggeredByLabel = this.lastInfluence.label
      }
      this.peerChain++
    } else if (isAutoPrompt(prompt)) {
      // Claude Code started this turn itself (a background agent finished, a hook woke it): the user did
      // not speak, so whatever steered the previous turns still applies.
      state = { promptId, origin: 'none', peerInfluenced: this.influencedSinceUser, startedAt: now }
      if (this.influencedSinceUser && this.lastInfluence) {
        state.triggeredBy = this.lastInfluence.messageId
        state.triggeredByLabel = this.lastInfluence.label
      }
    } else {
      state = { promptId, origin: 'user', peerInfluenced: false, startedAt: now }
      this.peerChain = 0
      this.influencedSinceUser = false
    }
    this.remember(state)
    if (TurnTracker.gated(state) || state.origin === 'user') this.onChange?.()
    return state
  }

  /** Messages were injected into the turn (UserPromptSubmit, PostToolBatch, PostToolUse or Stop). */
  markInfluenced(promptId: string | undefined, influence: Influence): TurnState {
    const turn = this.forPrompt(promptId)
    this.influence(turn, influence)
    return turn
  }

  private influence(turn: TurnState, influence: Influence | undefined, origin?: Origin): void {
    if (!turn.peerInfluenced) {
      turn.peerInfluenced = true
      if (influence) {
        turn.triggeredBy = influence.messageId
        turn.triggeredByLabel = influence.label
      }
    }
    if (origin && turn.origin !== 'peer') turn.origin = origin
    this.influencedSinceUser = true
    if (influence) this.lastInfluence = influence
    this.onChange?.()
  }

  /** A Stop continuation counts toward the idle fuse like a wake does. */
  noteContinuation(): void {
    this.peerChain++
  }

  /**
   * The turn a tool call belongs to. An unknown prompt_id (a turn Claude Code started without a
   * UserPromptSubmit we saw) inherits peer influence from deliveries since the last user prompt.
   */
  forPrompt(promptId: string | undefined): TurnState {
    if (promptId) {
      const known = this.turns.get(promptId)
      if (known) return known
    } else if (this.current) {
      return this.current
    }
    const state: TurnState = {
      promptId: promptId ?? `unknown-${randomBase32(8)}`,
      origin: 'none',
      peerInfluenced: this.influencedSinceUser,
      startedAt: this.now(),
    }
    if (this.influencedSinceUser && this.lastInfluence) {
      state.triggeredBy = this.lastInfluence.messageId
      state.triggeredByLabel = this.lastInfluence.label
    }
    this.remember(state)
    return state
  }

  /** The gate applies to turns a colleague started or steered. */
  static gated(turn: TurnState): boolean {
    return turn.peerInfluenced || turn.origin === 'peer'
  }

  /** A colleague-influenced state exists right now (the current turn, or deliveries since the user spoke). */
  get influenced(): boolean {
    return this.influencedSinceUser || (this.current !== undefined && TurnTracker.gated(this.current))
  }

  get lastInfluencer(): Influence | undefined {
    return this.lastInfluence
  }

  /** SubagentStart inside a gated turn: everything that subagent does stays gated. */
  noteSubagent(agentId: string, turn: TurnState): void {
    if (!TurnTracker.gated(turn)) return
    const influence = turn.triggeredBy
      ? { messageId: turn.triggeredBy, label: turn.triggeredByLabel ?? 'a colleague' }
      : this.lastInfluence
    this.subagents.set(agentId, influence ? { at: this.now(), influence } : { at: this.now() })
    while (this.subagents.size > MAX_SUBAGENTS) {
      const oldest = this.subagents.keys().next().value
      if (oldest === undefined) break
      this.subagents.delete(oldest)
    }
    this.onChange?.()
  }

  gatedSubagent(agentId: string | undefined): Influence | true | undefined {
    if (!agentId) return undefined
    const hit = this.subagents.get(agentId)
    return hit ? (hit.influence ?? true) : undefined
  }

  /** Files written during a gated turn, so running them later in the turn is reviewed. */
  noteWrites(turn: TurnState, writes: readonly { path: string; content: string | null }[]): void {
    if (writes.length === 0) return
    turn.written ??= new Map()
    for (const w of writes) {
      turn.written.delete(w.path)
      turn.written.set(w.path, w.content)
    }
    while (turn.written.size > MAX_WRITTEN) {
      const oldest = turn.written.keys().next().value
      if (oldest === undefined) break
      turn.written.delete(oldest)
    }
  }

  noteTaint(turn: TurnState, taint: string): void {
    if (turn.taint) return
    turn.taint = taint
    this.onChange?.()
  }

  /** /clear and resume: a different conversation, so old turns no longer apply. */
  reset(): void {
    this.turns.clear()
    this.subagents.clear()
    this.current = undefined
    this.peerChain = 0
    this.influencedSinceUser = false
    this.lastInfluence = undefined
    this.onChange?.()
  }

  /** Gate-relevant state for persistence: gated turns, the since-user flag, gated subagents. */
  snapshot(): TurnSnapshot {
    const snap: TurnSnapshot = { influencedSinceUser: this.influencedSinceUser, turns: [], subagents: [] }
    if (this.lastInfluence) snap.lastInfluence = this.lastInfluence
    for (const t of this.turns.values()) {
      if (!TurnTracker.gated(t)) continue
      const row: TurnSnapshot['turns'][number] = {
        promptId: t.promptId,
        origin: t.origin,
        startedAt: t.startedAt,
      }
      if (t.triggeredBy) row.triggeredBy = t.triggeredBy
      if (t.triggeredByLabel) row.triggeredByLabel = t.triggeredByLabel
      if (t.taint) row.taint = t.taint
      snap.turns.push(row)
    }
    for (const [id, s] of this.subagents)
      snap.subagents.push({ id, at: s.at, ...(s.influence ? { influence: s.influence } : {}) })
    return snap
  }

  /**
   * Restores persisted state (a daemon restart under a running session). Gated turns and subagents only
   * ever add gating; the since-user flag is restored only for the same conversation.
   */
  restore(snap: TurnSnapshot, sameConversation: boolean, maxAgeMs: number): void {
    const now = this.now()
    for (const t of snap.turns) {
      if (now - t.startedAt > maxAgeMs || this.turns.has(t.promptId)) continue
      const state: TurnState = {
        promptId: t.promptId,
        origin: t.origin,
        peerInfluenced: true,
        startedAt: t.startedAt,
      }
      if (t.triggeredBy) state.triggeredBy = t.triggeredBy
      if (t.triggeredByLabel) state.triggeredByLabel = t.triggeredByLabel
      if (t.taint) state.taint = t.taint
      this.turns.set(t.promptId, state)
    }
    for (const s of snap.subagents) {
      if (now - s.at > maxAgeMs || this.subagents.has(s.id)) continue
      this.subagents.set(s.id, s.influence ? { at: s.at, influence: s.influence } : { at: s.at })
    }
    if (sameConversation && snap.influencedSinceUser) {
      this.influencedSinceUser = true
      if (snap.lastInfluence) this.lastInfluence = snap.lastInfluence
    }
  }

  private takeWake(id: string, now: number): WakeRecord | undefined {
    const rec = this.wakes.get(id)
    if (!rec) return undefined
    this.wakes.delete(id)
    return now - rec.issuedAt <= WAKE_TTL_MS ? rec : undefined
  }

  private remember(state: TurnState): void {
    this.turns.delete(state.promptId)
    this.turns.set(state.promptId, state)
    this.current = state
    while (this.turns.size > MAX_TURNS) {
      const oldest = this.turns.keys().next().value
      if (oldest === undefined) break
      this.turns.delete(oldest)
    }
  }
}
