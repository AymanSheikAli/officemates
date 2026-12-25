import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AnonymousAudit, ROWS_PER_ACTION_HOURLY } from '../../src/hub/anon-audit'
import { AuditChain } from '../../src/hub/audit-chain'
import { HubDb } from '../../src/hub/db'
import { addressKey } from '../../src/hub/http'
import { AmountWindow, RecentKeys, SlidingWindowLimiter } from '../../src/hub/ratelimit'
import { databaseClass } from '../../src/hub/sqlite'
import { silentLogger } from '../../src/shared/log'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A second connection, as someone editing hub.db behind the hub's back would use. */
function tamper(d: HubDb, sql: string): void {
  const raw = new (databaseClass())(d.path)
  try {
    raw.exec(sql)
  } finally {
    raw.close()
  }
}

function db(): HubDb {
  const dir = mkdtempSync(join(tmpdir(), 'om-hub-'))
  dirs.push(dir)
  return HubDb.open(dir, { create: true })
}

describe('addressKey', () => {
  it('keeps IPv4 addresses and groups IPv6 by /64', () => {
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7')
    expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(addressKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(addressKey('2001:0db8:0001:0002:ffff:1:2:3')).toBe('2001:db8:1:2::/64')
    expect(addressKey('2001:db8:1:3::1')).not.toBe(addressKey('2001:db8:1:2::1'))
    expect(addressKey('fe80::1%en0')).toBe('fe80:0:0:0::/64')
    expect(addressKey('::1')).toBe('0:0:0:0::/64')
    expect(addressKey('not:an:address::x::')).toBe('not:an:address::x::')
  })
})

describe('AmountWindow', () => {
  it('budgets an amount per key over a sliding minute', () => {
    const w = new AmountWindow(60_000)
    expect(w.retryAfter('d', 6, 10, 0)).toBe(0)
    w.add('d', 6, 0)
    expect(w.retryAfter('d', 4, 10, 1_000)).toBe(0)
    expect(w.retryAfter('d', 5, 10, 1_000)).toBe(59_000)
    expect(w.retryAfter('d', 11, 10, 1_000)).toBe(-1)
    expect(w.retryAfter('other', 10, 10, 1_000)).toBe(0)
    expect(w.retryAfter('d', 5, 10, 60_001)).toBe(0)
    w.prune(60_001)
    expect(w.retryAfter('d', 10, 10, 60_001)).toBe(0)
  })
})

describe('AnonymousAudit', () => {
  it('writes one row per address, action and hour, then a summary of the rest', () => {
    const rows: { action: string; detail: Record<string, unknown> }[] = []
    const a = new AnonymousAudit((_actor, action, _target, detail) => rows.push({ action, detail }))
    const hour = 60 * 60_000
    for (let i = 0; i < 30; i++) a.record('login.fail', '198.51.100.1', null, {}, 1_000 + i)
    a.record('pair.fail', '198.51.100.1', null, { reason: 'unknown' }, 2_000)
    a.record('login.fail', '2001:db8:1:2::1', null, {}, 2_000)
    a.record('login.fail', '2001:db8:1:2::99', null, {}, 2_001)
    expect(rows.map((r) => r.action)).toEqual(['login.fail', 'pair.fail', 'login.fail'])
    a.flush(1_000 + hour)
    expect(rows.at(-1)).toMatchObject({ action: 'login.fail', detail: { repeated: 29 } })
    a.flush(10 * hour, true)
    expect(rows.filter((r) => r.detail.repeated !== undefined)).toHaveLength(2)
  })

  it('stops at an hourly number of rows per kind and says so at once, then how many it left out', () => {
    const rows: { action: string; detail: Record<string, unknown> }[] = []
    const a = new AnonymousAudit((_actor, action, _target, detail) => rows.push({ action, detail }))
    for (let i = 0; i < 600; i++) a.record('device.auth_fail', `10.0.${i >> 8}.${i & 255}`, null, {}, 1_000)
    expect(rows.filter((r) => r.action === 'device.auth_fail')).toHaveLength(ROWS_PER_ACTION_HOURLY)
    // The moment the budget runs out, not only at the end of the hour.
    expect(rows.filter((r) => r.action === 'audit.suppressed')).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ action: 'device.auth_fail' }) }),
    ])
    a.record('device.auth_fail', '10.9.9.9', null, {}, 1_000 + 60 * 60_000)
    const summary = rows.filter((r) => r.action === 'audit.suppressed').at(-1)
    expect(summary?.detail).toMatchObject({ action: 'device.auth_fail', count: 600 - ROWS_PER_ACTION_HOURLY })
  })

  it('keeps a budget per kind, so a flood of bad logins cannot hide bad invite codes (hub-internet F5)', () => {
    const rows: { action: string; detail: Record<string, unknown> }[] = []
    const a = new AnonymousAudit((_actor, action, _target, detail) => rows.push({ action, detail }))
    for (let i = 0; i < 600; i++) a.record('login.fail', `10.1.${i >> 8}.${i & 255}`, null, {}, 1_000 + i)
    a.record('pair.fail', '192.0.2.77', null, { reason: 'unknown', name: 'x' }, 5_000)
    a.record('device.auth_fail', '192.0.2.78', 'd_x', { reason: 'bad-signature' }, 5_001)
    expect(rows.find((r) => r.action === 'pair.fail')?.detail).toMatchObject({ ip: '192.0.2.77' })
    expect(rows.find((r) => r.action === 'device.auth_fail')?.detail).toMatchObject({ ip: '192.0.2.78' })
  })

  it('writes the running count every 10 minutes and when the hub stops', () => {
    const rows: { action: string; detail: Record<string, unknown> }[] = []
    const a = new AnonymousAudit((_actor, action, _target, detail) => rows.push({ action, detail }))
    const counts = () =>
      rows
        .filter((r) => r.action === 'audit.suppressed' && r.detail.count !== undefined)
        .map((r) => r.detail.count)
    for (let i = 0; i < 250; i++) a.record('pair.fail', `10.2.${i >> 8}.${i & 255}`, null, {}, 1_000)
    a.flush(1_000 + 5 * 60_000)
    expect(counts()).toEqual([])
    a.flush(1_000 + 10 * 60_000)
    expect(counts()).toEqual([50])
    for (let i = 0; i < 7; i++) a.record('pair.fail', `10.3.0.${i}`, null, {}, 1_000 + 11 * 60_000)
    a.flush(1_000 + 12 * 60_000, true)
    expect(counts()).toEqual([50, 7])
  })
})

describe('limiter memory (hub-internet hardening)', () => {
  it('forgets the least recently used addresses past its key limit', () => {
    // The audit measured ~575 bytes per address kept for an hour: 60k rotating addresses, +34 MB.
    const l = new SlidingWindowLimiter([{ windowMs: 60 * 60_000, max: 50 }], 1000)
    for (let i = 0; i < 50; i++) l.hit('early', 0)
    expect(l.retryAfter('early', 0)).toBeGreaterThan(0)
    for (let i = 0; i < 60_000; i++) l.hit(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, 1 + i)
    expect(l.size).toBe(1000)
    expect(l.retryAfter('early', 60_001)).toBe(0)
    for (let i = 0; i < 50; i++) l.hit('busy', 70_000)
    expect(l.retryAfter('busy', 70_000)).toBeGreaterThan(0)
  })

  it('keeps only the hits a window can count per key', () => {
    const l = new SlidingWindowLimiter([{ windowMs: 60_000, max: 3 }])
    for (let i = 0; i < 1000; i++) l.hit('k', 1_000 + i)
    expect(l.retryAfter('k', 2_000)).toBe(1_997 + 60_000 - 2_000)
    l.prune(70_000)
    expect(l.size).toBe(0)
  })

  it('bounds amount windows and recent-key sets the same way', () => {
    const w = new AmountWindow(60_000, 100)
    for (let i = 0; i < 5000; i++) w.add(`d${i}`, 1, i)
    expect(w.size).toBe(100)
    const r = new RecentKeys(1_000, 3)
    for (const k of ['a', 'b', 'c', 'd']) r.add(k, 0)
    expect(r.size).toBe(3)
    expect(r.has('a', 0)).toBe(false)
    expect(r.has('d', 500)).toBe(true)
    expect(r.has('d', 1_001)).toBe(false)
  })
})

describe('AuditChain', () => {
  function append(d: HubDb, n: number): void {
    for (let i = 0; i < n; i++)
      d.appendAudit({ ts: i, actor: 'test', action: 'row', target: null, detail: { i } })
  }

  it('verifies in steps, rescans old rows and notices a cut-back head', () => {
    const d = db()
    const chain = new AuditChain(d, silentLogger)
    append(d, 30)
    expect(chain.step(10)).toBe(false)
    expect(chain.status().verified).toEqual({ through: 10, complete: false })
    while (!chain.step(10)) {}
    expect(chain.status()).toMatchObject({ ok: true, verified: { through: 30, complete: true } })
    d.close()
  })

  it('reports an edit in the middle once the rescan reaches it', () => {
    const d = db()
    const chain = new AuditChain(d, silentLogger)
    append(d, 5)
    while (!chain.step()) {}
    expect(chain.status().ok).toBe(true)
    tamper(d, `UPDATE audit SET actor = 'mallory' WHERE seq = 2`)
    chain.step()
    expect(chain.status()).toMatchObject({ ok: false, brokenAt: 2 })
    d.close()
  })

  it('reports deleted newest rows against what this process wrote', () => {
    const d = db()
    const chain = new AuditChain(d, silentLogger)
    append(d, 3)
    tamper(d, 'DELETE FROM audit WHERE seq = 3')
    expect(chain.status().ok).toBe(false)
    d.close()
  })
})
