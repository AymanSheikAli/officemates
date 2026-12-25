export interface RateWindow {
  windowMs: number
  max: number
}

export type RateResult = { ok: true } | { ok: false; retryAfterMs: number }

/**
 * Keys one limiter remembers at most. Per-address limiters see as many keys as there are client addresses,
 * and a botnet (or a proxy that passes the client's own X-Forwarded-For) has many: past this, the key used
 * least recently is forgotten first.
 */
export const LIMITER_MAX_KEYS = 10_000

/** Moves a key to the end of the map's iteration order (most recently used). */
function touch<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
}

/** Forgets the least recently used keys until at most `max` are left. */
function evictOldest<V>(map: Map<string, V>, max: number): void {
  if (map.size <= max) return
  for (const key of map.keys()) {
    map.delete(key)
    if (map.size <= max) return
  }
}

/**
 * Sliding-window counter per key. Time is passed in so callers (and tests) control the clock.
 * Memory stays bounded: at most `maxKeys` keys, each holding at most the newest hits its largest window
 * can count.
 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly windows: readonly RateWindow[],
    private readonly maxKeys = LIMITER_MAX_KEYS,
  ) {}

  get size(): number {
    return this.hits.size
  }

  /** Milliseconds until one more hit fits in every window (0 = allowed now). */
  retryAfter(key: string, now: number, windows: readonly RateWindow[] = this.windows): number {
    const list = this.hits.get(key)
    if (!list) return 0
    let wait = 0
    for (const w of windows) {
      const inWindow = list.filter((t) => t > now - w.windowMs)
      if (inWindow.length >= w.max) {
        const oldestThatMustExpire = inWindow[inWindow.length - w.max] as number
        wait = Math.max(wait, oldestThatMustExpire + w.windowMs - now)
      }
    }
    return wait
  }

  /** Records a hit if it is allowed. */
  take(key: string, now: number, windows: readonly RateWindow[] = this.windows): RateResult {
    const wait = this.retryAfter(key, now, windows)
    if (wait > 0) return { ok: false, retryAfterMs: wait }
    this.hit(key, now, windows)
    return { ok: true }
  }

  /** Records a hit unconditionally (failed logins, bad invite codes). */
  hit(key: string, now: number, windows: readonly RateWindow[] = this.windows): void {
    const horizon = Math.max(...windows.map((w) => w.windowMs))
    // Only the newest `max` hits of a window decide its answer, so older ones need not be kept.
    const keep = Math.max(...windows.map((w) => w.max))
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - horizon)
    list.push(now)
    if (list.length > keep) list.splice(0, list.length - keep)
    touch(this.hits, key, list)
    evictOldest(this.hits, this.maxKeys)
  }

  reset(key: string): void {
    this.hits.delete(key)
  }

  prune(now: number): void {
    const horizon = Math.max(...this.windows.map((w) => w.windowMs))
    for (const [key, list] of this.hits) {
      const kept = list.filter((t) => t > now - horizon)
      if (kept.length === 0) this.hits.delete(key)
      else this.hits.set(key, kept)
    }
  }
}

/** Simple token bucket against floods on one connection. */
export class TokenBucket {
  private tokens: number
  private last: number

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    now: number,
  ) {
    this.tokens = capacity
    this.last = now
  }

  /** Takes `count` tokens, or none when there are fewer. */
  take(now: number, count = 1): boolean {
    this.tokens = Math.min(
      this.capacity,
      this.tokens + (Math.max(0, now - this.last) / 1000) * this.perSecond,
    )
    this.last = now
    if (this.tokens < count) return false
    this.tokens -= count
    return true
  }
}

/** How long a client that sent too many frames has to keep still before it counts as honest again. */
export const FLOOD_PAUSE_MS = 1000

/**
 * The frames one socket may send: a burst, then a steady rate. Those past it are dropped. Only the first
 * one is worth an answer ('warn'). A client that has as many dropped as the burst allows, without a pause,
 * is cut off ('close'). Single frames that fit in between do not make a flood honest.
 */
export class FrameBudget {
  private readonly bucket: TokenBucket
  private dropped = 0
  private droppedAt = 0

  constructor(
    private readonly burst: number,
    perSecond: number,
    now: number,
  ) {
    this.bucket = new TokenBucket(burst, perSecond, now)
  }

  judge(now: number): 'ok' | 'warn' | 'drop' | 'close' {
    if (this.bucket.take(now)) return 'ok'
    if (now - this.droppedAt >= FLOOD_PAUSE_MS) this.dropped = 0
    this.droppedAt = now
    this.dropped++
    if (this.dropped > this.burst) return 'close'
    return this.dropped === 1 ? 'warn' : 'drop'
  }
}

/** Sliding-window budget of an amount (bytes) per key. At most `maxKeys` keys are remembered. */
export class AmountWindow {
  private readonly entries = new Map<string, { at: number; amount: number }[]>()

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys = LIMITER_MAX_KEYS,
  ) {}

  get size(): number {
    return this.entries.size
  }

  /** Milliseconds until `amount` more fits under `max` (0 = now). An amount above max never fits: -1. */
  retryAfter(key: string, amount: number, max: number, now: number): number {
    if (amount > max) return -1
    const list = (this.entries.get(key) ?? []).filter((e) => e.at > now - this.windowMs)
    let used = list.reduce((sum, e) => sum + e.amount, 0)
    if (used + amount <= max) return 0
    for (const e of list) {
      used -= e.amount
      if (used + amount <= max) return e.at + this.windowMs - now
    }
    return this.windowMs
  }

  add(key: string, amount: number, now: number): void {
    const list = (this.entries.get(key) ?? []).filter((e) => e.at > now - this.windowMs)
    list.push({ at: now, amount })
    touch(this.entries, key, list)
    evictOldest(this.entries, this.maxKeys)
  }

  prune(now: number): void {
    for (const [key, list] of this.entries) {
      const kept = list.filter((e) => e.at > now - this.windowMs)
      if (kept.length === 0) this.entries.delete(key)
      else this.entries.set(key, kept)
    }
  }
}

/**
 * A bounded set of keys with the time each was last seen, forgetting the oldest past `maxKeys` and any
 * older than `ttlMs`.
 */
export class RecentKeys {
  private readonly seen = new Map<string, number>()

  constructor(
    private readonly ttlMs: number,
    private readonly maxKeys: number,
  ) {}

  get size(): number {
    return this.seen.size
  }

  add(key: string, at: number): void {
    touch(this.seen, key, at)
    evictOldest(this.seen, this.maxKeys)
  }

  has(key: string, now: number): boolean {
    const at = this.seen.get(key)
    if (at === undefined) return false
    if (now - at > this.ttlMs) {
      this.seen.delete(key)
      return false
    }
    return true
  }

  prune(now: number): void {
    for (const [key, at] of this.seen) if (now - at > this.ttlMs) this.seen.delete(key)
  }
}
