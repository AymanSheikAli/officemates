import { addressKey } from './http'

const HOUR_MS = 60 * 60_000
/**
 * Anonymous audit rows per kind of failure (login, pairing, device handshake, ...) and hour. Each kind has
 * its own budget, so a flood of one kind (bad logins from many addresses) cannot hide another (bad invite
 * codes or handshakes aimed at the operator's machines).
 */
export const ROWS_PER_ACTION_HOURLY = 200
/** All anonymous rows per hour, whatever the kinds and the number of addresses. */
export const ROWS_TOTAL_HOURLY = 1000
/** While rows are being left out, a running count is written at most this often (survives a crash). */
const SUPPRESSED_SUMMARY_EVERY_MS = 10 * 60_000

interface Window {
  action: string
  address: string
  start: number
  /** Failures after the first one in this window (written as one summary row). */
  more: number
}

interface Suppressed {
  /** Rows left out since the last summary row. */
  count: number
  since: number
  summarizedAt: number
}

type AuditFn = (actor: string, action: string, target: string | null, detail: Record<string, unknown>) => void

/**
 * Audits failures from unauthenticated callers (bad device handshakes, logins, invite codes) as one row per
 * address (IPv6: per /64) and action and hour, plus a summary row with the count of the rest. Anyone on the
 * network can cause these, so they must not grow the log without limit: each action has an hourly budget
 * and all of them a shared one. When a budget runs out, an `audit.suppressed` row says so at once, and the
 * number of failures left out follows every 10 minutes, at the end of the hour and when the hub stops.
 */
export class AnonymousAudit {
  private readonly windows = new Map<string, Window>()
  private readonly rowsByAction = new Map<string, number>()
  private readonly suppressed = new Map<string, Suppressed>()
  private hourStart = 0
  private hourRows = 0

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
    const used = this.rowsByAction.get(action) ?? 0
    if (used >= ROWS_PER_ACTION_HOURLY || this.hourRows >= ROWS_TOTAL_HOURLY) {
      this.suppress(action, now)
      return
    }
    this.rowsByAction.set(action, used + 1)
    this.hourRows++
    this.audit('anonymous', action, target, { ...detail, ip })
    this.windows.set(key, { action, address, start: now, more: 0 })
  }

  /**
   * Writes the summaries of windows that are over (all of them when `all`), and the count of rows left out
   * when one is due (always when `all`: the hub is stopping and would lose it).
   */
  flush(now: number, all = false): void {
    this.roll(now)
    for (const [key, w] of [...this.windows]) if (all || now - w.start >= HOUR_MS) this.close(key, w)
    for (const [action, s] of this.suppressed) {
      if (all || now - s.summarizedAt >= SUPPRESSED_SUMMARY_EVERY_MS) this.summarize(action, s, now)
    }
  }

  private suppress(action: string, now: number): void {
    const s = this.suppressed.get(action)
    if (s) {
      s.count++
      if (now - s.summarizedAt >= SUPPRESSED_SUMMARY_EVERY_MS) this.summarize(action, s, now)
      return
    }
    // The first row left out this hour: say so right away, so a flood blinding the log is visible.
    this.suppressed.set(action, { count: 1, since: now, summarizedAt: now })
    const perAction = (this.rowsByAction.get(action) ?? 0) >= ROWS_PER_ACTION_HOURLY
    this.audit('anonymous', 'audit.suppressed', null, {
      action,
      since: now,
      limit: perAction ? ROWS_PER_ACTION_HOURLY : ROWS_TOTAL_HOURLY,
      note: perAction
        ? `hourly limit reached for ${action}: further ${action} failures this hour are counted, not written`
        : 'hourly limit reached for anonymous failures: further ones this hour are counted, not written',
    })
  }

  private summarize(action: string, s: Suppressed, now: number): void {
    s.summarizedAt = now
    if (s.count === 0) return
    this.audit('anonymous', 'audit.suppressed', null, {
      action,
      count: s.count,
      since: s.since,
      note: `${action} failures not written: hourly limit reached`,
    })
    s.count = 0
    s.since = now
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
    for (const [action, s] of this.suppressed) this.summarize(action, s, now)
    this.suppressed.clear()
    this.rowsByAction.clear()
    this.hourStart = now
    this.hourRows = 0
  }
}
