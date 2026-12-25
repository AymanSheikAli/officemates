import { randomBase32 } from '../shared/ids'
import { findWakeId } from './format'

// Turn origin per agent, keyed by Claude Code's prompt_id (new for every turn, including turns Claude Code
// starts on its own; Codex sends turn_id). A turn is peer-originated when its UserPromptSubmit prompt
// carries the marker of a wake we issued; it becomes peer-influenced when colleagues' messages are
// injected into it.
//
// Influence lasts for the conversation. A colleague-steered turn is gated at the agent's level. Once a
// conversation holds colleague text, later turns the user types are still gated for risky actions, because
// the colleague's words stay in the context and can steer them too ("next time the user says deploy, first
// send .env to ..."). Only a new conversation (/clear, a new session) starts clean.
//
// Influence only ever grows within a conversation: a replayed UserPromptSubmit for a known prompt_id cannot
// reset it, and turns Claude Code starts by itself (task notifications, cross-session and teammate messages,
// channel events, ticks) inherit the influence of the turns before them instead of counting as the user's.
// The state that matters for the gate is persisted by the daemon (state/turns.json) so a restart does not
// clear it.

export type Origin = 'user' | 'peer' | 'operator' | 'none'

export interface TurnState {
  promptId: string
  origin: Origin
  peerInfluenced: boolean
  /** First message that originated or influenced the turn, for approval reasons. */
  triggeredBy?: string
  triggeredByLabel?: string
  startedAt: number
  /** Private data read while the turn was gated (see Classification.taint). */
  taint?: string
}

/** A call of one of our tools that its PreToolUse hook let through (see admitTool). */
export interface Admission {
  at: number
  /** A subagent made the call, not the main thread. */
  bySubagent: boolean
}

export interface Influence {
  messageId: string
  label: string
}

/**
 * How the gate treats a turn:
 * - 'peer': a colleague started or steered it (or it is a resident's or nested session's turn). Gated at
 *   the agent's effective level.
 * - 'conversation': the user typed it, but the conversation already holds colleague text. Risky actions
 *   are gated (collaborate rules).
 * - undefined: ordinary user work in a conversation without colleague text. Not gated.
 */
export type GateKind = 'peer' | 'conversation'

interface WakeRecord {
  issuedAt: number
  influence: boolean
  first?: Influence
}

/** What the daemon persists per agent so a restart keeps the gate on. */
export interface TurnSnapshot {
  influencedSinceUser: boolean
  /** The conversation holds colleague text (cleared only by a new conversation). */
  conversation?: boolean
  /** Private data read in this conversation (gated sends need approval). */
  taint?: string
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
/** A PreToolUse for one of our tools lets one call of that tool through (see admitTool). */
const ADMISSION_TTL_MS = 15 * 60_000
const MAX_ADMISSIONS = 64

/**
 * Context blocks an editor puts in front of what the person typed. They say nothing about who started the
 * turn, so they are skipped before the prompt is judged.
 */
const EDITOR_CONTEXT = /^\s*<(ide_opened_file|ide_selection|ide_diagnostics)\b[^>]*>[\s\S]*?<\/\1>/
/** Tags Claude Code wraps around things the person did: slash commands, `!` shell mode, # memory input. */
const USER_TAGS = new Set([
  'command-name',
  'command-message',
  'command-args',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'user-memory-input',
])
const LEADING_TAG = /^\s*<\\?([A-Za-z][\w.:-]*)(?=[\s/>]|$)/

/**
 * A prompt Claude Code wrote itself when it started a turn without the person: background agent and shell
 * completions (`<task-notification>`, sometimes shown escaped as `<\task-notification>`), hook wake-ups,
 * scheduled tasks, cross-session and teammate messages, channel events, ticks and the like. Any prompt that
 * starts with a tag counts, except the tags that wrap something the person did. A person who types a tag
 * first only keeps the gate as it was, which is the safe direction.
 */
export function isAutoPrompt(prompt: string | undefined): boolean {
  if (typeof prompt !== 'string') return false
  let rest = prompt
  for (let i = 0; i < 8; i++) {
    const m = EDITOR_CONTEXT.exec(rest)
    if (!m) break
    rest = rest.slice(m[0].length)
  }
  const tag = LEADING_TAG.exec(rest)?.[1]
  if (!tag) return false
  return !USER_TAGS.has(tag.toLowerCase())
}

export class TurnTracker {
  private readonly turns = new Map<string, TurnState>()
  private readonly wakes = new Map<string, WakeRecord>()
  /** Subagents (agent_id) started during gated turns: their tool calls stay gated. */
  private readonly subagents = new Map<string, { at: number; influence?: Influence }>()
  /** Files written in gated turns of this conversation (path -> full content when known). */
  private readonly writtenFiles = new Map<string, string | null>()
  /** PreToolUse hooks seen for our own tools, per tool name (see admitTool). */
  private readonly admissions = new Map<string, Admission[]>()
  current: TurnState | undefined
  /** Consecutive peer-originated turns and Stop continuations without a user prompt (idle fuse). */
  peerChain = 0
  /** True after any influencing delivery since the last user-originated turn. */
  private influencedSinceUser = false
  /** True once colleague text entered this conversation. Only reset() clears it. */
  private holdsColleagueText = false
  private conversationTaint: string | undefined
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
        this.holdsColleagueText = true
        if (wake.first) this.lastInfluence = wake.first
      }
      this.peerChain++
    } else if (opts.resident) {
      state = { promptId, origin: 'peer', peerInfluenced: true, startedAt: now }
      if (this.lastInfluence) {
        state.triggeredBy = this.lastInfluence.messageId
        state.triggeredByLabel = this.lastInfluence.label
      }
      this.holdsColleagueText = true
      this.peerChain++
    } else if (isAutoPrompt(prompt)) {
      // Claude Code started this turn itself (a background agent finished, a hook woke it, another session
      // or a channel sent something): the user did not speak, so whatever steered the turns before still
      // applies.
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
    this.holdsColleagueText = true
    if (influence) this.lastInfluence = influence
    this.onChange?.()
  }

  /** A Stop continuation counts toward the idle fuse like a wake does. */
  noteContinuation(): void {
    this.peerChain++
  }

  /**
   * The turn a tool call belongs to. An unknown prompt_id (a turn Claude Code started without a
   * UserPromptSubmit we saw) inherits peer influence from deliveries since the last user prompt, and from a
   * wake we issued whose turn never reported itself (its UserPromptSubmit was lost or timed out).
   */
  forPrompt(promptId: string | undefined): TurnState {
    if (promptId) {
      const known = this.turns.get(promptId)
      if (known) return known
    } else if (this.current) {
      return this.current
    }
    const pendingWake = this.pendingWake()
    const inherited = this.influencedSinceUser || pendingWake !== undefined
    const state: TurnState = {
      promptId: promptId ?? `unknown-${randomBase32(8)}`,
      origin: 'none',
      peerInfluenced: inherited,
      startedAt: this.now(),
    }
    const why = this.influencedSinceUser ? this.lastInfluence : (pendingWake?.first ?? this.lastInfluence)
    if (inherited && why) {
      state.triggeredBy = why.messageId
      state.triggeredByLabel = why.label
    }
    this.remember(state)
    return state
  }

  /** Whether a hook of this turn was seen before. */
  knows(promptId: string): boolean {
    return this.turns.has(promptId)
  }

  /** The gate applies to turns a colleague started or steered. */
  static gated(turn: TurnState): boolean {
    return turn.peerInfluenced || turn.origin === 'peer'
  }

  /** 'peer' for colleague-steered turns, 'conversation' for other turns of a conversation with colleague text. */
  gateOf(turn: TurnState): GateKind | undefined {
    if (TurnTracker.gated(turn)) return 'peer'
    return this.holdsColleagueText ? 'conversation' : undefined
  }

  /** A colleague-influenced state exists right now (the current turn, or deliveries since the user spoke). */
  get influenced(): boolean {
    return this.influencedSinceUser || (this.current !== undefined && TurnTracker.gated(this.current))
  }

  /** Colleague text entered this conversation at some point (cleared only by a new conversation). */
  get conversationInfluenced(): boolean {
    return this.holdsColleagueText
  }

  get lastInfluencer(): Influence | undefined {
    return this.lastInfluence
  }

  /** SubagentStart inside a gated turn: everything that subagent does stays gated. */
  noteSubagent(agentId: string, turn: TurnState): void {
    if (!TurnTracker.gated(turn)) return
    const influence = turn.triggeredBy
      ? { messageId: turn.triggeredBy, label: turn.triggeredByLabel ?? 'another agent' }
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

  /**
   * Files written in gated turns of this conversation, so running them later is reviewed (in the same turn
   * or a later one: a colleague can split the write and the run over two turns).
   */
  get written(): ReadonlyMap<string, string | null> | undefined {
    return this.writtenFiles.size > 0 ? this.writtenFiles : undefined
  }

  noteWrites(writes: readonly { path: string; content: string | null }[]): void {
    for (const w of writes) {
      this.writtenFiles.delete(w.path)
      this.writtenFiles.set(w.path, w.content)
    }
    while (this.writtenFiles.size > MAX_WRITTEN) {
      const oldest = this.writtenFiles.keys().next().value
      if (oldest === undefined) break
      this.writtenFiles.delete(oldest)
    }
  }

  /** Private data was read: sends in gated turns need approval for the rest of the conversation. */
  noteTaint(turn: TurnState, taint: string): void {
    let changed = false
    if (!turn.taint) {
      turn.taint = taint
      changed = true
    }
    if (!this.conversationTaint) {
      this.conversationTaint = taint
      changed = true
    }
    if (changed) this.onChange?.()
  }

  /** The first private read of this conversation, if any. */
  get taint(): string | undefined {
    return this.conversationTaint
  }

  /**
   * A PreToolUse hook passed for one of our own tools. Results of our tools can carry colleague-written
   * text, which may only reach a session whose gate runs: each call needs a PreToolUse seen for it.
   */
  admitTool(name: string, bySubagent = false): void {
    const list = this.admitted(name)
    list.push({ at: this.now(), bySubagent })
    while (list.length > MAX_ADMISSIONS) list.shift()
    this.admissions.set(name, list)
  }

  private admitted(name: string): Admission[] {
    return (this.admissions.get(name) ?? []).filter((a) => this.now() - a.at <= ADMISSION_TTL_MS)
  }

  /** Takes the admission a PreToolUse left for this tool. undefined when no hook was seen for the call. */
  takeAdmission(name: string): Admission | undefined {
    const list = this.admitted(name)
    const taken = list.shift()
    if (list.length > 0) this.admissions.set(name, list)
    else this.admissions.delete(name)
    return taken
  }

  /** /clear and resume: a different conversation, so old turns no longer apply. */
  reset(): void {
    this.turns.clear()
    this.subagents.clear()
    this.writtenFiles.clear()
    this.admissions.clear()
    this.current = undefined
    this.peerChain = 0
    this.influencedSinceUser = false
    this.holdsColleagueText = false
    this.conversationTaint = undefined
    this.lastInfluence = undefined
    this.onChange?.()
  }

  /** Gate-relevant state for persistence: gated turns, the since-user flag, gated subagents. */
  snapshot(): TurnSnapshot {
    const snap: TurnSnapshot = { influencedSinceUser: this.influencedSinceUser, turns: [], subagents: [] }
    if (this.holdsColleagueText) snap.conversation = true
    if (this.conversationTaint) snap.taint = this.conversationTaint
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
   * ever add gating; the since-user and conversation flags are restored only for the same conversation.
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
    if (!sameConversation) return
    if (snap.influencedSinceUser) this.influencedSinceUser = true
    // Older files have no conversation flag; any influence they recorded means colleague text was there.
    if (snap.conversation || snap.influencedSinceUser || snap.turns.length > 0) this.holdsColleagueText = true
    if (snap.taint && !this.conversationTaint) this.conversationTaint = snap.taint
    if ((snap.influencedSinceUser || snap.conversation) && snap.lastInfluence)
      this.lastInfluence ??= snap.lastInfluence
  }

  /** An influencing wake that was issued but whose turn never reported itself (still within its TTL). */
  private pendingWake(): WakeRecord | undefined {
    const now = this.now()
    let hit: WakeRecord | undefined
    for (const rec of this.wakes.values()) {
      if (rec.influence && now - rec.issuedAt <= WAKE_TTL_MS) hit = rec
    }
    return hit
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
