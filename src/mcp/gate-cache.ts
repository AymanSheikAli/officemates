// Remembers which turns (prompt_ids) were started or steered by colleagues' messages, so the PreToolUse
// gate can fail closed for exactly those turns when the daemon cannot be reached. Bounded and in memory:
// it only has to bridge a daemon outage within a live session.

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

  markPeer(promptId: unknown): void {
    if (typeof promptId === 'string' && promptId) this.peerPrompts.set(promptId, true)
  }

  isPeer(promptId: unknown): boolean {
    return typeof promptId === 'string' && promptId !== '' && this.peerPrompts.get(promptId) === true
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
