import { existsSync } from 'node:fs'
import { readJsonFile, writeJsonAtomic } from '../shared/config'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'

// Ids of messages this machine already handled, for as long as an envelope is accepted at all. The inbox
// forgets old items (it keeps a few hundred), so without this a hub could replay a genuine, signed but
// already handled message once the inbox pruned it.

/**
 * Envelopes older than this are refused outright; ids are remembered exactly this long. It is a day more than
 * the hub keeps a message, so that what it delivers on the last day is accepted.
 */
export const ENVELOPE_MAX_AGE_MS = LIMITS.MESSAGE_KEEP_MS + 24 * 60 * 60_000
const MAX_IDS = 50_000

export class SeenIds {
  private readonly ids = new Map<string, number>()
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly file: string,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = readJsonFile(this.file) as { ids?: Record<string, unknown> }
      for (const [id, ts] of Object.entries(raw.ids ?? {})) {
        if (typeof ts === 'number' && Number.isFinite(ts)) this.ids.set(id, ts)
      }
      this.prune()
    } catch (e) {
      this.log.warn('seen-ids.json is unreadable; starting empty', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  has(id: string): boolean {
    return this.ids.has(id)
  }

  /** `ts` is the envelope's own (signed) timestamp. */
  add(id: string, ts: number): void {
    this.ids.set(id, ts)
    if (this.ids.size > MAX_IDS) this.prune()
    if (this.timer) return
    this.timer = setTimeout(() => this.flush(), 500)
    this.timer.unref()
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.prune()
    try {
      writeJsonAtomic(this.file, { version: 1, ids: Object.fromEntries(this.ids) })
    } catch (e) {
      this.log.warn('cannot write seen-ids.json', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  private prune(): void {
    const cutoff = this.now() - ENVELOPE_MAX_AGE_MS
    for (const [id, ts] of this.ids) if (ts < cutoff) this.ids.delete(id)
    while (this.ids.size > MAX_IDS) {
      const oldest = this.ids.keys().next().value
      if (oldest === undefined) break
      this.ids.delete(oldest)
    }
  }
}
