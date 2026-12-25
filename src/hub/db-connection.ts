import { chmodSync, existsSync } from 'node:fs'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type { Row } from './db-rows'

/** One SQLite connection: prepared statements and transactions. Only the db-*.ts files write SQL. */
export class DbConnection {
  private readonly statements = new Map<string, StatementSync>()
  private depth = 0
  private closed = false

  protected constructor(
    private readonly db: DatabaseSync,
    readonly path: string,
  ) {}

  close(): void {
    if (this.closed) return
    this.closed = true
    this.statements.clear()
    this.db.close()
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** Called after a transaction is on disk, or was undone. */
  protected onTransactionEnd(_committed: boolean): void {}

  protected configure(): void {
    this.exec('PRAGMA busy_timeout = 5000')
    this.exec('PRAGMA journal_mode = WAL')
    this.exec('PRAGMA synchronous = NORMAL')
    this.exec('PRAGMA foreign_keys = ON')
    this.restrictPermissions()
  }

  private restrictPermissions(): void {
    // The database holds the hub's private key: owner-only, including the WAL side files.
    for (const suffix of ['', '-wal', '-shm']) {
      const p = this.path + suffix
      try {
        if (existsSync(p)) chmodSync(p, 0o600)
      } catch {
        // Best effort (e.g. a read-only bind mount); the data dir itself is 0700.
      }
    }
  }

  private q(sql: string): StatementSync {
    let s = this.statements.get(sql)
    if (!s) {
      s = this.db.prepare(sql)
      this.statements.set(sql, s)
    }
    return s
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  get(sql: string, params: Record<string, SQLInputValue> = {}): Row | undefined {
    return this.q(sql).get(params) as Row | undefined
  }

  all(sql: string, params: Record<string, SQLInputValue> = {}): Row[] {
    return this.q(sql).all(params) as Row[]
  }

  run(sql: string, params: Record<string, SQLInputValue> = {}): number {
    return Number(this.q(sql).run(params).changes)
  }

  /** Runs fn atomically. Nested calls become savepoints. fn must be synchronous. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      const sp = `sp_${this.depth}`
      this.db.exec(`SAVEPOINT ${sp}`)
      this.depth++
      try {
        const result = fn()
        this.db.exec(`RELEASE ${sp}`)
        return result
      } catch (e) {
        this.db.exec(`ROLLBACK TO ${sp}`)
        this.db.exec(`RELEASE ${sp}`)
        throw e
      } finally {
        this.depth--
      }
    }
    // IMMEDIATE takes the write lock up front, so a CLI process writing at the same time waits
    // (busy_timeout) instead of failing halfway through.
    this.db.exec('BEGIN IMMEDIATE')
    this.depth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      this.onTransactionEnd(true)
      return result
    } catch (e) {
      this.onTransactionEnd(false)
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Already rolled back by SQLite.
      }
      throw e
    } finally {
      this.depth = 0
    }
  }
}
