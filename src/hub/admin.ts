import { randomToken, sha256Hex, timingSafeEqualStr } from '../shared/crypto'
import { HubDb } from './db'
import { type InviteOptions, newInvite } from './invites'

export const ADMIN_TOKEN_KEY = 'admin_token_hash'

export interface IssuedInvite {
  /** Normalized code (10 lowercase base32 chars). */
  code: string
  /** XXXX-XXXX-XX, what people type. */
  display: string
  expiresAt: number
}

/** Stores a new invite (hash only) and audits it. */
export function issueInvite(db: HubDb, opts: InviteOptions, actor: string, now: number): IssuedInvite {
  const invite = newInvite(now, opts)
  db.tx(() => {
    db.insertInvite({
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
      target: null,
      detail: { autoApprove: invite.autoApprove, expiresAt: invite.expiresAt },
    })
  })
  return { code: invite.code, display: invite.display, expiresAt: invite.expiresAt }
}

/** Replaces the admin token (stored as sha256 only) and signs every operator out. */
export function setAdminToken(db: HubDb, actor: string, now: number): string {
  const token = randomToken(32)
  db.tx(() => {
    const rotated = db.getMeta(ADMIN_TOKEN_KEY) !== undefined
    db.setMeta(ADMIN_TOKEN_KEY, sha256Hex(token))
    db.deleteAllSessions()
    db.appendAudit({
      ts: now,
      actor,
      action: rotated ? 'admin.token_rotate' : 'admin.token_create',
      target: null,
    })
  })
  return token
}

export function adminTokenMatches(db: HubDb, token: string): boolean {
  const stored = db.getMeta(ADMIN_TOKEN_KEY)
  if (!stored) return false
  return timingSafeEqualStr(sha256Hex(token), stored)
}

/**
 * CLI: create an invite in the data dir of a hub that may be running. SQLite WAL makes the concurrent
 * write safe, and the running hub reads invites from the database, so no restart is needed.
 */
export function createInviteInDataDir(dataDir: string, opts: InviteOptions = {}): IssuedInvite {
  const db = HubDb.open(dataDir, { create: false })
  try {
    return issueInvite(db, opts, 'cli', Date.now())
  } finally {
    db.close()
  }
}

/** CLI: `officemates hub token --rotate`. Works while the hub runs; existing operator sessions end. */
export function rotateAdminToken(dataDir: string): string {
  const db = HubDb.open(dataDir, { create: false })
  try {
    return setAdminToken(db, 'cli', Date.now())
  } finally {
    db.close()
  }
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
  const db = HubDb.open(dataDir, { create: false })
  try {
    const check = db.verifyAuditChain()
    const head = db.auditHead()
    return {
      verified: check.checked,
      ok: check.ok,
      ...(check.brokenAt !== undefined ? { brokenAt: check.brokenAt } : {}),
      ...(head ? { head } : {}),
    }
  } finally {
    db.close()
  }
}
