import { spawnSync } from 'node:child_process'
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AUDIT_GENESIS, type AuditRecord, auditHash, verifyAuditRows } from '../../src/hub/audit'
import { dbPath, HubDb } from '../../src/hub/db'
import { isSqliteExperimentalWarning, loadSqlite } from '../../src/hub/sqlite'
import { canonicalJson } from '../../src/shared/canonical'
import { sha256Hex } from '../../src/shared/crypto'
import { OfficematesError } from '../../src/shared/errors'
import { tempDir } from './helpers'

const dirs: string[] = []
const fresh = () => {
  const d = tempDir('om-db-')
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function chain(n: number): AuditRecord[] {
  const rows: AuditRecord[] = []
  let prev = AUDIT_GENESIS
  for (let seq = 1; seq <= n; seq++) {
    const entry = {
      seq,
      ts: 1000 + seq,
      actor: 'operator',
      action: `a${seq}`,
      target: null,
      detail: { n: seq },
    }
    const hash = auditHash(prev, entry)
    rows.push({ ...entry, prevHash: prev, hash })
    prev = hash
  }
  return rows
}

describe('audit chain (pure)', () => {
  it('hashes prev_hash + canonicalJson({seq,ts,actor,action,target,detail})', () => {
    const entry = { seq: 1, ts: 5, actor: 'hub', action: 'hub.start', target: null, detail: { b: 1, a: 2 } }
    const expected = sha256Hex(
      `${AUDIT_GENESIS}${canonicalJson({ seq: 1, ts: 5, actor: 'hub', action: 'hub.start', target: null, detail: { a: 2, b: 1 } })}`,
    )
    expect(auditHash(AUDIT_GENESIS, entry)).toBe(expected)
  })

  it('verifies an intact chain and pinpoints tampering', () => {
    const rows = chain(5)
    expect(verifyAuditRows(rows)).toEqual({ ok: true, checked: 5 })
    const tampered = rows.map((r) => (r.seq === 3 ? { ...r, detail: { n: 99 } } : r))
    expect(verifyAuditRows(tampered)).toMatchObject({ ok: false, brokenAt: 3 })
    const removed = rows.filter((r) => r.seq !== 2)
    expect(verifyAuditRows(removed)).toMatchObject({ ok: false, brokenAt: 3 })
    const swapped = [rows[0], rows[2], rows[1], rows[3]] as AuditRecord[]
    expect(verifyAuditRows(swapped).ok).toBe(false)
    expect(verifyAuditRows([{ ...(rows[0] as AuditRecord), prevHash: 'f'.repeat(64) }]).ok).toBe(false)
    expect(verifyAuditRows([])).toEqual({ ok: true, checked: 0 })
  })
})

describe('HubDb', () => {
  it('creates a WAL database readable only by the owner', () => {
    const dir = fresh()
    const db = HubDb.open(dir, { create: true })
    try {
      expect(statSync(dbPath(dir)).mode & 0o777).toBe(0o600)
      expect(statSync(dir).mode & 0o077).toBe(0)
      expect(db.getMeta('schema_version')).toBe('1')
    } finally {
      db.close()
    }
  })

  it('refuses to create a database when asked to open an existing hub', () => {
    const dir = fresh()
    expect(() => HubDb.open(join(dir, 'missing'), { create: false })).toThrow(OfficematesError)
    expect(existsSync(join(dir, 'missing'))).toBe(false)
  })

  it('appends a verifiable audit chain, also from a second connection', () => {
    const dir = fresh()
    const hub = HubDb.open(dir, { create: true })
    const cli = HubDb.open(dir, { create: false })
    try {
      for (let i = 0; i < 5; i++) {
        hub.appendAudit({ ts: i, actor: 'hub', action: 'x', detail: { i, nested: { z: 1, a: [1, 2] } } })
        cli.appendAudit({ ts: i, actor: 'cli', action: 'y', target: `t${i}` })
      }
      expect(hub.verifyAuditChain()).toEqual({ ok: true, checked: 10 })
      const page = hub.listAudit(3)
      expect(page.map((r) => r.seq)).toEqual([10, 9, 8])
      expect(hub.listAudit(3, 8).map((r) => r.seq)).toEqual([7, 6, 5])
    } finally {
      cli.close()
      hub.close()
    }
  })

  it('detects rows edited behind its back', () => {
    const dir = fresh()
    const db = HubDb.open(dir, { create: true })
    try {
      db.appendAudit({
        ts: 1,
        actor: 'operator',
        action: 'device.approve',
        target: 'd_x',
        detail: { name: 'a' },
      })
      db.appendAudit({ ts: 2, actor: 'operator', action: 'device.revoke', target: 'd_x' })
      const { DatabaseSync } = loadSqlite()
      const raw = new DatabaseSync(dbPath(dir))
      raw.exec(`UPDATE audit SET detail_json = '{"name":"b"}' WHERE seq = 1`)
      raw.close()
      expect(db.verifyAuditChain()).toMatchObject({ ok: false, brokenAt: 1 })
    } finally {
      db.close()
    }
  })

  it('rolls back nested transactions independently', () => {
    const dir = fresh()
    const db = HubDb.open(dir, { create: true })
    try {
      db.tx(() => {
        db.setMeta('outer', '1')
        expect(() =>
          db.tx(() => {
            db.setMeta('inner', '1')
            throw new Error('boom')
          }),
        ).toThrow('boom')
        db.setMeta('after', '1')
      })
      expect(db.getMeta('outer')).toBe('1')
      expect(db.getMeta('inner')).toBeUndefined()
      expect(db.getMeta('after')).toBe('1')
      expect(() =>
        db.tx(() => {
          db.setMeta('gone', '1')
          throw new Error('x')
        }),
      ).toThrow('x')
      expect(db.getMeta('gone')).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('lets an invite be used once, before it expires', () => {
    const dir = fresh()
    const db = HubDb.open(dir, { create: true })
    try {
      db.insertInvite({
        id: 'i1',
        codeHash: 'h1',
        createdAt: 0,
        expiresAt: 100,
        autoApprove: true,
        createdBy: 'cli',
      })
      expect(db.useInvite('h1', 50, 'd_a')).toBe(true)
      expect(db.useInvite('h1', 51, 'd_b')).toBe(false)
      expect(db.getInvite('h1')).toMatchObject({ usedAt: 50, usedBy: 'd_a' })
      db.insertInvite({
        id: 'i2',
        codeHash: 'h2',
        createdAt: 0,
        expiresAt: 100,
        autoApprove: false,
        createdBy: 'cli',
      })
      expect(db.useInvite('h2', 100, 'd_c')).toBe(false)
    } finally {
      db.close()
    }
  })
})

describe('node:sqlite warning filter', () => {
  it('recognizes only the SQLite experimental warning', () => {
    const msg = 'SQLite is an experimental feature and might change at any time'
    expect(isSqliteExperimentalWarning(msg, ['ExperimentalWarning'])).toBe(true)
    expect(isSqliteExperimentalWarning(msg, [{ type: 'ExperimentalWarning' }])).toBe(true)
    expect(isSqliteExperimentalWarning(msg, ['DeprecationWarning'])).toBe(false)
    expect(isSqliteExperimentalWarning('VM modules are experimental', ['ExperimentalWarning'])).toBe(false)
    const err = new Error(msg)
    err.name = 'ExperimentalWarning'
    expect(isSqliteExperimentalWarning(err, [])).toBe(true)
  })

  it('mutes the SQLite warning in a fresh process and lets other warnings through', () => {
    const dir = fresh()
    const script = join(dir, 'load.ts')
    const loader = join(process.cwd(), 'src/hub/sqlite.ts')
    writeFileSync(
      script,
      `import { loadSqlite } from ${JSON.stringify(loader)}\n` +
        `const { DatabaseSync } = loadSqlite()\n` +
        `new DatabaseSync(':memory:').close()\n` +
        `process.emitWarning('custom check', 'ExperimentalWarning')\n`,
    )
    const r = spawnSync(join(process.cwd(), 'node_modules/.bin/tsx'), [script], { encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('custom check')
    expect(r.stderr).not.toMatch(/SQLite is an experimental/)
  }, 20_000)
})
