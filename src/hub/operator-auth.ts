import { randomToken, sha256Hex } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { adminTokenMatches } from './admin'
import type { HubCore } from './core'
import type { SessionRow } from './db'
import { FAILURE_WINDOWS } from './directory'
import { addressKey } from './http'
import { SlidingWindowLimiter } from './ratelimit'

export const SESSION_COOKIE = 'om_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000
const TOUCH_EVERY_MS = 60_000
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{20,128}$/

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>()
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (name && !out.has(name)) out.set(name, value)
  }
  return out
}

export function sessionCookie(token: string, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_TTL_MS / 1000}`,
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function clearedSessionCookie(secure: boolean): string {
  const attrs = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0']
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

/** Operator login with the admin token, cookie sessions stored as hashes. */
export class OperatorAuth {
  private readonly failures = new SlidingWindowLimiter(FAILURE_WINDOWS)
  private readonly touchedAt = new Map<string, number>()

  constructor(private readonly core: HubCore) {}

  prune(now: number): void {
    this.failures.prune(now)
    for (const [k, t] of this.touchedAt) if (now - t > TOUCH_EVERY_MS) this.touchedAt.delete(k)
  }

  /** Returns the new session token for the cookie. The admin token hash is read fresh, so rotations apply at once. */
  login(token: string, ip: string): { token: string; expiresAt: number } {
    const now = this.core.now()
    const address = addressKey(ip)
    const wait = this.failures.retryAfter(address, now)
    if (wait > 0) {
      throw new OfficematesError('rate_limited', 'too many failed logins; try again later', {
        retryAfterMs: wait,
      })
    }
    if (!adminTokenMatches(this.core.db, token)) {
      this.failures.hit(address, now)
      this.core.anonAudit.record('login.fail', ip, null, {}, now)
      throw new OfficematesError('unauthorized', 'invalid token')
    }
    const session = randomToken(32)
    const expiresAt = now + SESSION_TTL_MS
    this.core.db.insertSession({ idHash: sha256Hex(session), createdAt: now, expiresAt, lastSeenAt: now })
    this.core.audit('operator', 'login.ok', null, { ip })
    return { token: session, expiresAt }
  }

  /** The valid session behind a Cookie header, if any. */
  session(cookieHeader: string | undefined): SessionRow | undefined {
    const token = parseCookies(cookieHeader).get(SESSION_COOKIE)
    if (!token || !SESSION_TOKEN_RE.test(token)) return undefined
    const now = this.core.now()
    const idHash = sha256Hex(token)
    const s = this.core.db.getSession(idHash)
    if (!s || s.expiresAt <= now) return undefined
    const last = this.touchedAt.get(idHash) ?? 0
    if (now - last >= TOUCH_EVERY_MS) {
      this.touchedAt.set(idHash, now)
      this.core.db.touchSession(idHash, now)
    }
    return s
  }

  logout(cookieHeader: string | undefined): void {
    const s = this.session(cookieHeader)
    if (!s) return
    this.core.db.deleteSession(s.idHash)
    this.touchedAt.delete(s.idHash)
    this.core.audit('operator', 'logout', null)
    this.core.checkSessions(this.core.now())
  }
}
