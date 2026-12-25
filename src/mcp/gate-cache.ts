// Remembers which turns (prompt_ids) were started or steered by colleagues' messages, and whether the
// conversation holds colleague text at all, so the PreToolUse gate can fail closed when the daemon cannot be
// reached: for those turns, and (influence lasts for the conversation) for every later turn of the same
// conversation, including turns Claude Code starts by itself. Bounded and in memory; the gate file
// (gate-marker.ts) carries the conversation flag across a restart of this server.

const MAX_PROMPTS = 512
const MAX_TOOL_USES = 2048
const TTL_MS = 12 * 60 * 60 * 1000

class BoundedMap<V> {
  private readonly map = new Map<string, { value: V; at: number }>()
  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
  ) {}

  set(key: string, value: V, now = Date.now()): void {
    this.map.delete(key)
    this.map.set(key, { value, at: now })
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }

  get(key: string, now = Date.now()): V | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (now - hit.at > this.ttlMs) {
      this.map.delete(key)
      return undefined
    }
    return hit.value
  }

  get size(): number {
    return this.map.size
  }
}

export class PeerTurnCache {
  private readonly peerPrompts = new BoundedMap<true>(MAX_PROMPTS, TTL_MS)
  private readonly toolUsePrompt = new BoundedMap<string>(MAX_TOOL_USES, TTL_MS)
  private conversation = false
  private session: string | undefined
  /** Called when the conversation first holds colleague text. */
  onInfluenced: (() => void) | undefined
  /** Called when a new conversation starts (a different session_id, e.g. after /clear). */
  onNewConversation: (() => void) | undefined

  constructor(sessionId?: string) {
    if (sessionId) this.session = sessionId
  }

  /** Colleague text reached this turn (and with it the conversation). */
  markPeer(promptId: unknown): void {
    if (typeof promptId === 'string' && promptId) this.peerPrompts.set(promptId, true)
    this.markConversation()
  }

  /** The conversation holds colleague text, whatever turn it came in. */
  markConversation(): void {
    if (this.conversation) return
    this.conversation = true
    this.onInfluenced?.()
  }

  isPeer(promptId: unknown): boolean {
    return typeof promptId === 'string' && promptId !== '' && this.peerPrompts.get(promptId) === true
  }

  /** The conversation holds colleague text: risky calls must not run while the gate is unreachable. */
  get influenced(): boolean {
    return this.conversation
  }

  get sessionId(): string | undefined {
    return this.session
  }

  /**
   * The session_id of a hook. A different one than before is a new conversation (/clear or resume): the
   * daemon resets its record too, and the colleague text of the old one is no longer in the context.
   */
  noteSession(sessionId: unknown): void {
    if (typeof sessionId !== 'string' || !sessionId) return
    if (this.session === undefined) {
      this.session = sessionId
      return
    }
    if (sessionId === this.session) return
    this.session = sessionId
    if (this.conversation) {
      this.conversation = false
      this.onNewConversation?.()
    }
  }

  /** PreToolUse tells us which turn a tool call belongs to; model calls only carry the tool_use_id. */
  noteToolUse(toolUseId: unknown, promptId: unknown): void {
    if (typeof toolUseId === 'string' && toolUseId && typeof promptId === 'string' && promptId) {
      this.toolUsePrompt.set(toolUseId, promptId)
    }
  }

  promptOfToolUse(toolUseId: unknown): string | undefined {
    return typeof toolUseId === 'string' ? this.toolUsePrompt.get(toolUseId) : undefined
  }

  get peerCount(): number {
    return this.peerPrompts.size
  }
}
