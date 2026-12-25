import { describe, expect, it } from 'vitest'
import {
  checkInvite,
  clampInviteTtl,
  hashInviteCode,
  INVITE_TTL_MIN_MS,
  inviteLookupHash,
  newInvite,
} from '../../src/hub/invites'
import { FLOOD_PAUSE_MS, FrameBudget, SlidingWindowLimiter, TokenBucket } from '../../src/hub/ratelimit'
import { sha256Hex } from '../../src/shared/crypto'
import { LIMITS } from '../../src/shared/limits'

describe('invite codes', () => {
  it('creates 10-char codes shown as XXXX-XXXX-XX with a 15 minute default TTL', () => {
    const inv = newInvite(1_000)
    expect(inv.code).toMatch(/^[0-9a-hjkmnp-tv-z]{10}$/)
    expect(inv.display).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2}$/)
    expect(inv.display.replace(/-/g, '').toLowerCase()).toBe(inv.code)
    expect(inv.expiresAt).toBe(1_000 + LIMITS.INVITE_TTL_DEFAULT_MS)
    // The operator approves each machine unless the invite says otherwise.
    expect(inv.autoApprove).toBe(false)
    expect(newInvite(0, { autoApprove: true }).autoApprove).toBe(true)
  })

  it('stores only a domain-separated hash', () => {
    const inv = newInvite(0)
    expect(inv.codeHash).toBe(hashInviteCode(inv.code))
    expect(inv.codeHash).not.toBe(sha256Hex(inv.code))
    expect(inv.codeHash).not.toContain(inv.code)
  })

  it('looks codes up the way people type them', () => {
    const inv = newInvite(0)
    expect(inviteLookupHash(inv.display)).toBe(inv.codeHash)
    expect(inviteLookupHash(` ${inv.display.toLowerCase()} `)).toBe(inv.codeHash)
    expect(inviteLookupHash(inv.code)).toBe(inv.codeHash)
    expect(inviteLookupHash('nope')).toBeNull()
    expect(inviteLookupHash('UUUU-UUUU-UU')).toBeNull()
  })

  it('clamps the TTL', () => {
    expect(clampInviteTtl()).toBe(LIMITS.INVITE_TTL_DEFAULT_MS)
    expect(clampInviteTtl(5)).toBe(INVITE_TTL_MIN_MS)
    expect(clampInviteTtl(Number.POSITIVE_INFINITY)).toBe(LIMITS.INVITE_TTL_DEFAULT_MS)
    expect(clampInviteTtl(LIMITS.INVITE_TTL_MAX_MS * 2)).toBe(LIMITS.INVITE_TTL_MAX_MS)
    expect(clampInviteTtl(30 * 60_000)).toBe(30 * 60_000)
  })

  it('checks unknown, used and expired codes', () => {
    expect(checkInvite(undefined, 0)).toEqual({ ok: false, reason: 'unknown' })
    expect(checkInvite({ expiresAt: 100, usedAt: 5 }, 10)).toEqual({ ok: false, reason: 'used' })
    expect(checkInvite({ expiresAt: 100, usedAt: null }, 100)).toEqual({ ok: false, reason: 'expired' })
    expect(checkInvite({ expiresAt: 100, usedAt: null }, 99)).toEqual({ ok: true })
  })

  it('produces distinct codes', () => {
    const codes = new Set(Array.from({ length: 500 }, () => newInvite(0).code))
    expect(codes.size).toBe(500)
  })
})

describe('SlidingWindowLimiter', () => {
  it('allows up to max per window and reports when the next hit fits', () => {
    const l = new SlidingWindowLimiter([{ windowMs: 1000, max: 3 }])
    expect(l.take('k', 0).ok).toBe(true)
    expect(l.take('k', 100).ok).toBe(true)
    expect(l.take('k', 200).ok).toBe(true)
    const r = l.take('k', 300)
    expect(r).toEqual({ ok: false, retryAfterMs: 700 })
    expect(l.take('other', 300).ok).toBe(true)
    expect(l.take('k', 1001).ok).toBe(true)
  })

  it('applies every window (10 per minute and 50 per hour)', () => {
    const l = new SlidingWindowLimiter([
      { windowMs: 60_000, max: 10 },
      { windowMs: 3_600_000, max: 50 },
    ])
    let t = 0
    for (let i = 0; i < 50; i++) {
      l.hit('ip', t)
      t += 7_000
    }
    expect(l.retryAfter('ip', t)).toBeGreaterThan(60_000)
    expect(l.retryAfter('ip', 3_600_001)).toBe(0)
  })

  it('records failures unconditionally and can be reset or pruned', () => {
    const l = new SlidingWindowLimiter([{ windowMs: 1000, max: 2 }])
    l.hit('k', 0)
    l.hit('k', 0)
    l.hit('k', 0)
    expect(l.retryAfter('k', 10)).toBe(990)
    l.reset('k')
    expect(l.retryAfter('k', 10)).toBe(0)
    l.hit('k', 0)
    l.prune(5_000)
    expect(l.retryAfter('k', 5_000)).toBe(0)
  })

  it('accepts a per-call window (policy changes take effect at once)', () => {
    const l = new SlidingWindowLimiter([{ windowMs: 60_000, max: 20 }])
    expect(l.take('a', 0, [{ windowMs: 60_000, max: 1 }]).ok).toBe(true)
    expect(l.take('a', 1, [{ windowMs: 60_000, max: 1 }]).ok).toBe(false)
    expect(l.take('a', 2).ok).toBe(true)
  })
})

describe('TokenBucket', () => {
  it('allows a burst, then refills over time', () => {
    const b = new TokenBucket(3, 1, 0)
    expect([b.take(0), b.take(0), b.take(0), b.take(0)]).toEqual([true, true, true, false])
    expect(b.take(999)).toBe(false)
    expect(b.take(2000)).toBe(true)
  })
})

describe('FrameBudget', () => {
  it('answers the first frame past the budget, and cuts off whoever goes on', () => {
    const b = new FrameBudget(3, 1, 0)
    const verdicts = Array.from({ length: 7 }, () => b.judge(0))
    expect(verdicts).toEqual(['ok', 'ok', 'ok', 'warn', 'drop', 'drop', 'close'])
  })

  it('does the same to a flood that is slow enough for single frames to fit in', () => {
    const b = new FrameBudget(200, 50, 0)
    const verdicts = Array.from({ length: 600 }, (_, ms) => b.judge(ms))
    expect(verdicts.filter((v) => v === 'warn')).toHaveLength(1)
    expect(verdicts.indexOf('ok', verdicts.indexOf('warn'))).toBeGreaterThan(0)
    expect(verdicts).toContain('close')
  })

  it('starts anew for a client that paused', () => {
    const b = new FrameBudget(3, 1, 0)
    const flood = (at: number) => Array.from({ length: 6 }, () => b.judge(at))
    expect(flood(0)).toEqual(['ok', 'ok', 'ok', 'warn', 'drop', 'drop'])
    expect(flood(FLOOD_PAUSE_MS)).toEqual(['ok', 'warn', 'drop', 'drop', 'close', 'close'])
  })
})
