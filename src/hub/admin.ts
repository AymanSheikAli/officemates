import { randomBytes } from 'node:crypto'
import { randomToken, sha256Hex } from '../shared/crypto'
import { LINK_PLATFORM } from '../shared/protocol'
import { type DeviceRow, HubDb } from './db'
import { listLinks } from './db-links'
import { type InviteOptions, newInvite } from './invites'

/** Sign-in links printed on the hub machine (first start, `hub login-link`, `hub sign-out-all`). */
export const LOGIN_LINK_TTL_MS = 60 * 60_000
/** Sign-in links the office creates for another device. */
export const DEVICE_LINK_TTL_MS = 10 * 60_000
/** When `hub sign-out-all` last ran: machines that joined after it are listed by the next one. */
const SIGN_OUT_ALL_KEY = 'sign_out_all_at'

export interface IssuedInvite {
  /** Names the invite in the office; unrelated to the code. */
  id: string
  /** Normalized code (10 lowercase base32 chars). */
  code: string
  /** XXXX-XXXX-XX, what people type. */
  display: string
  expiresAt: number
  autoApprove: boolean
}

/** Stores a new invite (hash only) and audits it. `detail` adds to the audit row (who asked, from where). */
export function issueInvite(
  db: HubDb,
  opts: InviteOptions,
  actor: string,
  now: number,
  detail: Record<string, unknown> = {},
): IssuedInvite {
  const invite = newInvite(now, opts)
  const id = randomBytes(8).toString('hex')
  db.tx(() => {
    db.insertInvite({
      id,
      codeHash: invite.codeHash,
      createdAt: now,
      expiresAt: invite.expiresAt,
      autoApprove: invite.autoApprove,
      createdBy: actor,
    })
    db.appendAudit({
      ts: now,
      actor,
      action: 'invite.create',
      target: id,
      detail: { ...detail, autoApprove: invite.autoApprove, expiresAt: invite.expiresAt },
    })
  })
  return {
    id,
    code: invite.code,
    display: invite.display,
    expiresAt: invite.expiresAt,
    autoApprove: invite.autoApprove,
  }
}

/** What a sign-in link stores: a hash only, domain-separated from session cookie hashes. */
export function hashLoginToken(token: string): string {
  return sha256Hex(`officemates-login-link-v1|${token}`)
}

export interface IssuedLoginLink {
  /** Goes into `/login#t=<token>`; the hub keeps only its hash. */
  token: string
  expiresAt: number
}

/** A sign-in link that works once and expires after `ttlMs`. */
export function issueLoginLink(
  db: HubDb,
  opts: { ttlMs: number; actor: string; now: number; detail?: Record<string, unknown> },
): IssuedLoginLink {
  const token = randomToken(32)
  const expiresAt = opts.now + opts.ttlMs
  db.tx(() => {
    db.insertLoginLink({
      tokenHash: hashLoginToken(token),
      createdAt: opts.now,
      expiresAt,
      createdBy: opts.actor,
    })
    db.appendAudit({
      ts: opts.now,
      actor: opts.actor,
      action: 'login.link_create',
      target: null,
      detail: { ...opts.detail, expiresAt },
    })
  })
  return { token, expiresAt }
}

export interface SignOutAll {
  /** Sessions that ended. */
  sessions: number
  /** Unused sign-in links that were cancelled. */
  links: number
  /** Unused invites that were revoked. */
  invites: number
  /** When the previous sign-out-all ran; undefined when this is the first. */
  since?: number
  /** Machines that joined after `since` (all of them on the first run), oldest first. */
  joined: DeviceRow[]
  /** Names of the connected apps. Their tokens are no sign-ins and still work. */
  apps: string[]
  /** A fresh sign-in link, so the operator can get back in. */
  link: IssuedLoginLink
}

/**
 * Signs every browser out, cancels unused sign-in links, revokes unused invites, lists the machines that
 * joined since the last time, and issues a new sign-in link. One transaction: nothing half done.
 */
export function signOutAll(db: HubDb, actor: string, now: number): SignOutAll {
  return db.tx(() => {
    const previous = db.getMeta(SIGN_OUT_ALL_KEY)
    const since = previous !== undefined && /^\d+$/.test(previous) ? Number(previous) : undefined
    const sessions = db.deleteAllSessions()
    const links = db.cancelOpenLoginLinks(now, 'cancelled:sign-out-all')
    const invites = db.deleteOpenInvites(now)
    const joined = db
      .listDevices()
      // The machine record the connected apps live on is no computer anybody could know or remove.
      .filter((d) => d.platform !== LINK_PLATFORM && (since === undefined || d.createdAt > since))
      .sort((a, b) => a.createdAt - b.createdAt)
    db.setMeta(SIGN_OUT_ALL_KEY, String(now))
    db.appendAudit({
      ts: now,
      actor,
      action: 'operator.sign_out_all',
      target: null,
      detail: {
        sessions,
        links,
        invites,
        joinedSince: joined.map((d) => ({ id: d.id, name: d.name, status: d.status })),
        ...(since !== undefined ? { since } : {}),
      },
    })
    const link = issueLoginLink(db, { ttlMs: LOGIN_LINK_TTL_MS, actor, now })
    const apps = listLinks(db).map((l) => l.name)
    return { sessions, links, invites, joined, apps, link, ...(since !== undefined ? { since } : {}) }
  })
}

export function withDataDir<T>(dataDir: string, fn: (db: HubDb) => T): T {
  const db = HubDb.open(dataDir, { create: false })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/**
 * CLI: create an invite in the data dir of a hub that may be running. SQLite WAL makes the concurrent
 * write safe, and the running hub reads invites from the database, so no restart is needed.
 */
export function createInviteInDataDir(dataDir: string, opts: InviteOptions = {}): IssuedInvite {
  return withDataDir(dataDir, (db) => issueInvite(db, opts, 'cli', Date.now()))
}

/** CLI: `officemates hub login-link`. Works while the hub runs. */
export function createLoginLinkInDataDir(dataDir: string): IssuedLoginLink {
  return withDataDir(dataDir, (db) =>
    issueLoginLink(db, { ttlMs: LOGIN_LINK_TTL_MS, actor: 'cli', now: Date.now() }),
  )
}

/** CLI: `officemates hub sign-out-all`. A running hub closes the office tabs within seconds. */
export function signOutAllInDataDir(dataDir: string): SignOutAll {
  return withDataDir(dataDir, (db) => signOutAll(db, 'cli', Date.now()))
}

export interface AuditSummary {
  /** Rows that verified, from the first one on. */
  verified: number
  ok: boolean
  /** seq of the first row that does not verify. */
  brokenAt?: number
  head?: { seq: number; hash: string }
}

/**
 * CLI: verifies the whole audit chain of a hub data dir (the hub may be running) and returns its head.
 * Kept somewhere else, the head lets an operator notice later that newest rows were deleted.
 */
export function auditSummaryInDataDir(dataDir: string): AuditSummary {
  return withDataDir(dataDir, (db) => {
    const check = db.verifyAuditChain()
    const head = db.auditHead()
    return {
      verified: check.checked,
      ok: check.ok,
      ...(check.brokenAt !== undefined ? { brokenAt: check.brokenAt } : {}),
      ...(head ? { head } : {}),
    }
  })
}
