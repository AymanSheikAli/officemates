import { addressKey } from './http'

const HOUR_MS = 60 * 60_000
/** Anonymous audit rows the hub writes per hour, whatever the number of addresses. */
const HOURLY_ROWS_MAX = 500

interface Window {
  action: string
  address: string
  start: number
  /** Failures after the first one in this window (written as one summary row). */
  more: number
}

type AuditFn = (actor: string, action: string, target: string | null, detail: Record<string, unknown>) => void

/**
 * Audits failures from unauthenticated callers (bad device handshakes, logins, invite codes) as one row per
 * address (IPv6: per /64) and action and hour, plus a summary row with the count of the rest, and stops at
 * a hub-wide number of rows per hour. Anyone on the network can cause these, so they must not grow the
 * log without limit.
 */
export class AnonymousAudit {
  private readonly windows = new Map<string, Window>()
  private hourStart = 0
  private hourRows = 0
  private suppressed = 0

  constructor(private readonly audit: AuditFn) {}

  record(action: string, ip: string, target: string | null, detail: Record<string, unknown>, now: number) {
    this.roll(now)
    const address = addressKey(ip)
    const key = `${action}|${address}`
    const w = this.windows.get(key)
    if (w && now - w.start < HOUR_MS) {
      w.more++
      return
    }
    if (w) this.close(key, w)
    if (this.hourRows >= HOURLY_ROWS_MAX) {
      this.suppressed++
      return
    }
    this.hourRows++
    this.audit('anonymous', action, target, { ...detail, ip })
    this.windows.set(key, { action, address, start: now, more: 0 })
  }

  /** Writes the summaries of windows that are over (all of them when `all`). */
  flush(now: number, all = false): void {
    this.roll(now)
    for (const [key, w] of [...this.windows]) if (all || now - w.start >= HOUR_MS) this.close(key, w)
  }

  private close(key: string, w: Window): void {
    this.windows.delete(key)
    if (w.more === 0) return
    this.audit('anonymous', w.action, null, {
      ip: w.address,
      repeated: w.more,
      since: w.start,
      note: 'further failures from this address within the hour',
    })
  }

  private roll(now: number): void {
    if (now - this.hourStart < HOUR_MS) return
    if (this.suppressed > 0) {
      this.audit('anonymous', 'audit.suppressed', null, {
        count: this.suppressed,
        since: this.hourStart,
        note: 'anonymous failures not written: hourly limit reached',
      })
    }
    this.hourStart = now
    this.hourRows = 0
    this.suppressed = 0
  }
}
