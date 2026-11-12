// Receiver-side brakes (the hub has its own): a per-sender rate limit, dropping identical repeats, and
// per-agent queue caps. They protect an agent's context from a buggy or compromised colleague.

export interface InboundFilterOptions {
  /** Messages one sender may put into one local agent's inbox per minute. */
  perSenderPerMinute: number
  /** An identical text from the same sender within this window is dropped. */
  repeatWindowMs: number
  /** How many recent texts per sender and recipient are remembered for the repeat check. */
  repeatHistory: number
}

export const DEFAULT_INBOUND: InboundFilterOptions = {
  perSenderPerMinute: 30,
  repeatWindowMs: 10 * 60_000,
  repeatHistory: 6,
}

export type InboundVerdict = 'ok' | 'rate' | 'repeat'

interface SenderState {
  times: number[]
  recent: { norm: string; at: number }[]
}

export function normalizeForRepeat(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

export class InboundFilter {
  private readonly state = new Map<string, SenderState>()

  constructor(private readonly opts: InboundFilterOptions = DEFAULT_INBOUND) {}

  /** Records the message when it passes. Keys are per (sender, recipient) pair. */
  check(sender: string, recipient: string, text: string, now: number): InboundVerdict {
    const key = `${sender}>${recipient}`
    let s = this.state.get(key)
    if (!s) {
      s = { times: [], recent: [] }
      this.state.set(key, s)
    }
    s.times = s.times.filter((t) => now - t < 60_000)
    s.recent = s.recent.filter((r) => now - r.at < this.opts.repeatWindowMs)
    const norm = normalizeForRepeat(text)
    // Short acknowledgements repeat naturally ("ok", "thanks"); only longer texts count as a repeat.
    if (norm.length >= 12 && s.recent.some((r) => r.norm === norm)) return 'repeat'
    if (s.times.length >= this.opts.perSenderPerMinute) return 'rate'
    s.times.push(now)
    s.recent.push({ norm, at: now })
    if (s.recent.length > this.opts.repeatHistory) s.recent.shift()
    return 'ok'
  }

  prune(now: number): void {
    for (const [key, s] of this.state) {
      const fresh =
        s.times.some((t) => now - t < 60_000) || s.recent.some((r) => now - r.at < this.opts.repeatWindowMs)
      if (!fresh) this.state.delete(key)
    }
  }
}
