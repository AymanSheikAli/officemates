export interface RateWindow {
  windowMs: number
  max: number
}

export type RateResult = { ok: true } | { ok: false; retryAfterMs: number }

/** Sliding-window counter per key. Time is passed in so callers (and tests) control the clock. */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(private readonly windows: readonly RateWindow[]) {}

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
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - horizon)
    list.push(now)
    this.hits.set(key, list)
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

/** Simple token bucket for per-connection frame floods. */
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

  take(now: number): boolean {
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.perSecond)
    this.last = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}
