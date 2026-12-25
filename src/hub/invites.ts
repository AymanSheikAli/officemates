import { sha256Hex } from '../shared/crypto'
import { formatInviteCode, newInviteCode, normalizeInviteCode } from '../shared/ids'
import { LIMITS } from '../shared/limits'

export const INVITE_TTL_MIN_MS = 60_000
/** Invites made in the office live at most a day; `officemates invite` on the hub machine allows a week. */
export const OFFICE_INVITE_TTL_MAX_MS = 24 * 60 * 60_000

export interface InviteOptions {
  /** Let the machine in as soon as it joins. Default false: the operator approves it in the office. */
  autoApprove?: boolean
  ttlMs?: number
}

export interface NewInvite {
  /** Normalized code (10 lowercase base32 chars). */
  code: string
  /** As shown to humans: XXXX-XXXX-XX. */
  display: string
  codeHash: string
  expiresAt: number
  autoApprove: boolean
}

/** Only the hash is stored; the code itself is shown once. */
export function hashInviteCode(normalizedCode: string): string {
  return sha256Hex(`officemates-invite-v1|${normalizedCode}`)
}

/** Hash for a user-typed code, or null when it cannot be a valid code. */
export function inviteLookupHash(input: string): string | null {
  const code = normalizeInviteCode(input)
  return code ? hashInviteCode(code) : null
}

export function clampInviteTtl(ttlMs?: number): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return LIMITS.INVITE_TTL_DEFAULT_MS
  return Math.min(LIMITS.INVITE_TTL_MAX_MS, Math.max(INVITE_TTL_MIN_MS, Math.round(ttlMs)))
}

export function newInvite(now: number, opts: InviteOptions = {}): NewInvite {
  const code = newInviteCode()
  return {
    code,
    display: formatInviteCode(code),
    codeHash: hashInviteCode(code),
    expiresAt: now + clampInviteTtl(opts.ttlMs),
    // A leaked code must not let a stranger's machine straight in: the operator approves each machine
    // after comparing the fingerprint `join` prints, unless they asked to skip that.
    autoApprove: opts.autoApprove ?? false,
  }
}

export interface InviteState {
  expiresAt: number
  usedAt: number | null
}

export type InviteCheck = { ok: true } | { ok: false; reason: 'unknown' | 'used' | 'expired' }

export function checkInvite(invite: InviteState | undefined, now: number): InviteCheck {
  if (!invite) return { ok: false, reason: 'unknown' }
  if (invite.usedAt !== null) return { ok: false, reason: 'used' }
  if (now >= invite.expiresAt) return { ok: false, reason: 'expired' }
  return { ok: true }
}
