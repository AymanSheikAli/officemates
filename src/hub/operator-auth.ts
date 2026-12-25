import { createHmac, type KeyObject } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { randomToken, sha256Hex, timingSafeEqualStr } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { randomBase32 } from '../shared/ids'
import { PAGE_KEY_HEADER, UI_PROTOCOL } from '../shared/protocol'
import { hashLoginToken } from './admin'
import type { HubCore } from './core'
import type { SessionRow } from './db'
import { FAILURE_WINDOWS } from './directory'
import { addressKey } from './http'
import { SlidingWindowLimiter } from './ratelimit'

export const SESSION_COOKIE = 'om_session'
/** A session ends 30 days after sign-in at the latest. */
export const SESSION_MAX_MS = 30 * 24 * 60 * 60_000
/** ...and after 7 days in which no browser used it. */
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60_000
/** Unused sign-in links the office may hold at once: each one is a way in. */
export const OPEN_LINKS_MAX = 20
/** Used links stay this long after they expire, so a second use is told "already used". */
const LINK_KEEP_MS = 24 * 60 * 60_000
const TOUCH_EVERY_MS = 60_000
const TOKEN_RE = /^[A-Za-z0-9_-]{20,128}$/
const USER_AGENT_MAX = 200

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
    `Max-Age=${SESSION_MAX_MS / 1000}`,
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function clearedSessionCookie(secure: boolean): string {
  const attrs = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0']
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

/** What a browser shows to prove that it is signed in. */
export interface Credentials {
  cookie: string | undefined
  pageKey: string | undefined
}

const single = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

/** The cookie and the page key of a request to the API. */
export function requestCredentials(headers: IncomingHttpHeaders): Credentials {
  return { cookie: headers.cookie, pageKey: single(headers[PAGE_KEY_HEADER]) }
}

/** The same of a WebSocket handshake, where the page key is an entry of Sec-WebSocket-Protocol. */
export function socketCredentials(headers: IncomingHttpHeaders): Credentials {
  const protocols = (headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim())
  const pageKey = protocols.includes(UI_PROTOCOL) ? protocols.find((p) => p !== UI_PROTOCOL) : undefined
  return { cookie: headers.cookie, pageKey }
}

/** The secret behind all page keys. It comes from the key of the office, so there is nothing more to keep. */
function pageSecretOf(officeKey: KeyObject): Buffer {
  const der = officeKey.export({ type: 'pkcs8', format: 'der' })
  return createHmac('sha256', der).update('officemates-page-key-v1').digest()
}

/** Who is behind a request or a socket frame, for the audit log. */
export interface OperatorContext {
  /** Public session id. */
  session: string
  ip: string | null
}

export interface ClientMeta {
  ip: string
  userAgent?: string | undefined
}

/** A signed-in browser as the office lists it. */
export interface SessionView {
  id: string
  createdAt: number
  lastSeenAt: number
  expiresAt: number
  address: string | null
  /** Short form, such as "Firefox 132 on Linux". */
  browser: string | null
  /** The browser that asked for the list. */
  current: boolean
}

// Control and bidirectional-override characters could disguise what the office shows.
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters on purpose
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

function cleanUserAgent(ua: string | undefined): string | null {
  const v = ua?.replace(UNSAFE_TEXT, '').trim().slice(0, USER_AGENT_MAX)
  return v ? v : null
}

const BROWSERS: [RegExp, string][] = [
  [/Edg(?:e|A|iOS)?\/(\d+)/, 'Edge'],
  [/(?:OPR|Opera)\/(\d+)/, 'Opera'],
  [/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox'],
  [/(?:Chrome|CriOS)\/(\d+)/, 'Chrome'],
  [/Version\/(\d+).*Safari\//, 'Safari'],
]
const SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
]

/** "Chrome 131 on macOS" from a User-Agent header; the start of the header when it is no browser. */
export function browserLabel(ua: string | null): string | null {
  if (!ua) return null
  let browser: string | undefined
  for (const [re, name] of BROWSERS) {
    const m = re.exec(ua)
    if (m) {
      browser = `${name} ${m[1]}`
      break
    }
  }
  const system = SYSTEMS.find(([re]) => re.test(ua))?.[1]
  if (browser && system) return `${browser} on ${system}`
  return browser ?? system ?? ua.slice(0, 40)
}

type FailReason = 'unknown' | 'used' | 'cancelled' | 'expired'

const NEW_LINK = 'Get a new one with `officemates hub login-link` on the computer the office runs on.'

function loginError(reason: FailReason): OfficematesError {
  switch (reason) {
    case 'used':
      return new OfficematesError(
        'expired',
        'This sign-in link was already used, and each link works once. If you did not use it, run ' +
          '`officemates hub sign-out-all` on the computer the office runs on.',
      )
    case 'cancelled':
      return new OfficematesError('expired', `This sign-in link was cancelled. ${NEW_LINK}`)
    case 'expired':
      return new OfficematesError('expired', `This sign-in link has expired. ${NEW_LINK}`)
    default:
      return new OfficematesError('unauthorized', `This sign-in link is not from this office. ${NEW_LINK}`)
  }
}

/**
 * Operator sign-in: one-time links (stored as hashes) are exchanged for cookie sessions (also stored as
 * hashes). Sessions end after a week without use or a month after sign-in, whichever comes first.
 *
 * Browsers send a cookie to every port of a computer, so any other local web server gets to see this one.
 * That is why a session also needs its page key, which only the page of this office keeps (localStorage is
 * separated by port) and sends itself.
 */
export class OperatorAuth {
  private readonly failures = new SlidingWindowLimiter(FAILURE_WINDOWS)
  private readonly touchedAt = new Map<string, number>()
  private acting: OperatorContext | undefined

  private readonly pageSecret: Buffer

  constructor(private readonly core: HubCore) {
    this.pageSecret = pageSecretOf(core.identity.privateKey)
  }

  /** The page key of a session. Whoever has only the cookie cannot work it out. */
  pageKey(sessionToken: string): string {
    return createHmac('sha256', this.pageSecret).update(sessionToken).digest('base64url')
  }

  prune(now: number): void {
    this.failures.prune(now)
    for (const [k, t] of this.touchedAt) if (now - t > TOUCH_EVERY_MS) this.touchedAt.delete(k)
    // An open office tab is a browser in use: it keeps its session from ending for lack of use.
    for (const ui of this.core.uis) {
      this.core.db.touchSession(ui.sessionHash, now, SESSION_MAX_MS, SESSION_IDLE_MS, null)
    }
    this.core.db.pruneLoginLinks(now - LINK_KEEP_MS)
  }

  /**
   * Exchanges a sign-in link for a session. The link is used up in the same transaction that creates the
   * session, so two browsers racing with one link get one session between them.
   */
  login(token: string, client: ClientMeta): { token: string; pageKey: string } {
    const now = this.core.now()
    const address = addressKey(client.ip)
    const wait = this.failures.retryAfter(address, now)
    if (wait > 0) {
      throw new OfficematesError('rate_limited', 'too many failed sign-ins; try again later', {
        retryAfterMs: wait,
      })
    }
    const db = this.core.db
    const tokenHash = TOKEN_RE.test(token) ? hashLoginToken(token) : undefined
    const sid = `s_${randomBase32(12)}`
    const session = randomToken(32)
    const userAgent = cleanUserAgent(client.userAgent)
    const ok =
      tokenHash !== undefined &&
      db.tx(() => {
        if (!db.useLoginLink(tokenHash, now, sid)) return false
        db.insertSession({
          idHash: sha256Hex(session),
          sid,
          createdAt: now,
          expiresAt: now + Math.min(SESSION_IDLE_MS, SESSION_MAX_MS),
          lastSeenAt: now,
          address: client.ip,
          userAgent,
        })
        return true
      })
    const link = tokenHash !== undefined ? db.getLoginLink(tokenHash) : undefined
    if (!ok) {
      const reason: FailReason = !link
        ? 'unknown'
        : link.usedAt === null
          ? 'expired'
          : link.usedBy?.startsWith('cancelled')
            ? 'cancelled'
            : 'used'
      this.failures.hit(address, now)
      this.core.anonAudit.record('login.fail', client.ip, null, { reason }, now)
      throw loginError(reason)
    }
    this.core.audit('operator', 'login.ok', null, {
      session: sid,
      ip: client.ip,
      browser: browserLabel(userAgent),
      link: link?.createdBy ?? 'unknown',
    })
    return { token: session, pageKey: this.pageKey(session) }
  }

  /**
   * Makes a sign-in link useless without signing anyone in: its token crossed a network others can read.
   * Returns whether there was an unused link to cancel.
   */
  cancelLink(token: string, why: string): boolean {
    if (!TOKEN_RE.test(token)) return false
    return this.core.db.useLoginLink(hashLoginToken(token), this.core.now(), `cancelled:${why}`)
  }

  /**
   * The live session behind a cookie and its page key, if any. `seen` records where the browser is now. A
   * cookie without the right key counts for nothing: not even as use of the session.
   */
  session({ cookie, pageKey }: Credentials, seen?: ClientMeta): SessionRow | undefined {
    const token = parseCookies(cookie).get(SESSION_COOKIE)
    if (!token || !TOKEN_RE.test(token)) return undefined
    if (!pageKey || !timingSafeEqualStr(pageKey, this.pageKey(token))) return undefined
    const now = this.core.now()
    const idHash = sha256Hex(token)
    const s = this.core.db.getSession(idHash)
    if (!s || s.expiresAt <= now) return undefined
    const moved = seen !== undefined && seen.ip !== s.address
    if (moved || now - (this.touchedAt.get(idHash) ?? 0) >= TOUCH_EVERY_MS) {
      this.touchedAt.set(idHash, now)
      this.core.db.touchSession(idHash, now, SESSION_MAX_MS, SESSION_IDLE_MS, seen?.ip ?? null)
    }
    return s
  }

  logout(credentials: Credentials, client?: ClientMeta): void {
    const s = this.session(credentials)
    if (!s) return
    this.core.db.deleteSession(s.idHash)
    this.touchedAt.delete(s.idHash)
    this.as({ session: s.sid, ip: client?.ip ?? s.address }, () =>
      this.core.audit('operator', 'logout', s.sid),
    )
    this.core.checkSessions(this.core.now())
  }

  /** Every signed-in browser, the one asking marked as current. */
  list(current: SessionRow): SessionView[] {
    return this.core.db.listSessions(this.core.now()).map((s) => ({
      id: s.sid,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt,
      address: s.address,
      browser: browserLabel(s.userAgent),
      current: s.idHash === current.idHash,
    }))
  }

  /** Ends one session by its public id; its office tabs close. False when there is no such session. */
  signOut(sid: string): boolean {
    const gone = this.core.db.deleteSessionBySid(sid)
    if (!gone) return false
    this.touchedAt.delete(gone.idHash)
    this.core.audit('operator', 'session.sign_out', sid, { address: gone.address })
    this.core.checkSessions(this.core.now())
    return true
  }

  /** Ends every session except `keep`. Returns how many ended. */
  signOutOthers(keep: SessionRow): number {
    const count = this.core.db.deleteSessionsExcept(keep.idHash)
    this.core.audit('operator', 'session.sign_out_others', null, { count })
    this.core.checkSessions(this.core.now())
    return count
  }

  /** Runs fn with `who` named on every audit row it writes as the operator. fn must be synchronous. */
  as<T>(who: OperatorContext | undefined, fn: () => T): T {
    const before = this.acting
    this.acting = who
    try {
      return fn()
    } finally {
      this.acting = before
    }
  }

  /** The same for an operator socket's frames: its session, at the address it last came from. */
  asSession<T>(sessionHash: string, fn: () => T): T {
    const s = this.core.db.getSession(sessionHash)
    return this.as(s ? { session: s.sid, ip: s.address } : undefined, fn)
  }

  /** Session id and address for an audit row the operator causes, when the hub knows them. */
  auditContext(): Record<string, string> {
    const who = this.acting
    if (!who) return {}
    return who.ip ? { session: who.session, ip: who.ip } : { session: who.session }
  }
}
