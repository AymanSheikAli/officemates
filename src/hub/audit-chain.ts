import type { KeyObject } from 'node:crypto'
import { signBytes } from '../shared/crypto'
import type { Logger } from '../shared/log'
import { AUDIT_GENESIS, type AuditRecord, auditHash } from './audit'
import type { HubDb } from './db'

/** New rows verified per step. A step hashes them synchronously (about 15 µs a row). */
const STEP_ROWS = 2_000
/** Already verified rows re-checked per step, so edits in the middle of the log still come to light. */
const RESCAN_ROWS = 1_000

export interface AuditHead {
  seq: number
  hash: string
}

export interface AuditChainStatus {
  ok: boolean
  /** seq of the first row that does not verify, or of the head that fell behind. */
  brokenAt?: number
  head: AuditHead | null
  verified: { through: number; complete: boolean }
}

/** The text a hub checkpoint signature covers. */
export function auditCheckpointPayload(hubId: string, head: AuditHead): string {
  return `officemates-audit-checkpoint\n${hubId}\n${head.seq}\n${head.hash}`
}

/**
 * Verifies the audit hash chain in steps instead of re-hashing every row on each request, and anchors it:
 * the hub remembers the newest row it wrote or verified, so a log that was cut back (newest rows deleted)
 * or rewritten from some row on no longer passes as intact. Each step also re-checks a slice of the rows
 * verified before (a rescan that cycles through the whole log), so an edit in the middle shows up after a
 * few views without any single request paying for the whole chain.
 */
export class AuditChain {
  /** Rows hashed so far (tests and diagnostics). */
  rowsChecked = 0
  private verifiedSeq = 0
  private verifiedHash = AUDIT_GENESIS
  private scanSeq = 0
  private scanHash = AUDIT_GENESIS
  private brokenAt: number | undefined
  private anchor: AuditHead | undefined
  private running = false
  private lastCheckpoint = ''

  constructor(
    private readonly db: HubDb,
    private readonly log: Logger,
    private readonly stopped: () => boolean = () => false,
  ) {
    // Every row this hub process appends, however it got there (operator actions, invites, token rotation).
    db.onAuditAppended = (head) => this.noteAppended(head)
  }

  /** The hub appended a row. */
  noteAppended(row: AuditHead): void {
    if (!this.anchor || row.seq > this.anchor.seq) this.anchor = { seq: row.seq, hash: row.hash }
  }

  /**
   * Verifies up to `max` rows after the verified point, plus a slice of the rescan when `rescan`. True when
   * it reached the head (or found a break).
   */
  step(max = STEP_ROWS, rescan = true): boolean {
    if (this.brokenAt !== undefined || this.db.isClosed) return true
    const rows = this.db.auditRowsAfter(this.verifiedSeq, max)
    let prev = this.verifiedHash
    let last = this.verifiedSeq
    for (const row of rows) {
      this.rowsChecked++
      if (!this.verifies(row, prev, last)) {
        this.brokenAt = row.seq
        return true
      }
      prev = row.hash
      last = row.seq
    }
    this.verifiedSeq = last
    this.verifiedHash = prev
    this.noteAppended({ seq: last, hash: prev })
    if (rescan) this.rescanStep()
    return rows.length < max || this.brokenAt !== undefined
  }

  /** Re-checks the next RESCAN_ROWS of the rows verified before; starts over once it reaches them all. */
  private rescanStep(): void {
    if (this.scanSeq >= this.verifiedSeq) {
      this.scanSeq = 0
      this.scanHash = AUDIT_GENESIS
    }
    const rows = this.db.auditRowsAfter(this.scanSeq, Math.min(RESCAN_ROWS, this.verifiedSeq - this.scanSeq))
    let prev = this.scanHash
    let last = this.scanSeq
    for (const row of rows) {
      if (row.seq > this.verifiedSeq) break
      this.rowsChecked++
      if (!this.verifies(row, prev, last)) {
        this.brokenAt = row.seq
        return
      }
      prev = row.hash
      last = row.seq
    }
    this.scanSeq = last
    this.scanHash = prev
    if (last === this.verifiedSeq && prev !== this.verifiedHash) this.brokenAt = last
  }

  private verifies(row: AuditRecord, prev: string, lastSeq: number): boolean {
    return row.seq > lastSeq && row.prevHash === prev && auditHash(prev, row) === row.hash
  }

  /** Verifies the rest in the background, one step per event-loop turn. */
  catchUp(): void {
    if (this.running) return
    this.running = true
    const tick = () => {
      if (this.stopped() || this.db.isClosed) {
        this.running = false
        return
      }
      let done = true
      try {
        done = this.step(STEP_ROWS, false)
      } catch (e) {
        this.log.error('audit verification failed', { error: e instanceof Error ? e.message : String(e) })
      }
      if (done) this.running = false
      else setImmediate(tick)
    }
    setImmediate(tick)
  }

  /** Starts over from the first row (an explicit full verification), in the background. */
  restart(): void {
    this.verifiedSeq = 0
    this.verifiedHash = AUDIT_GENESIS
    this.scanSeq = 0
    this.scanHash = AUDIT_GENESIS
    this.brokenAt = undefined
    this.catchUp()
  }

  status(): AuditChainStatus {
    const head = this.db.auditHead() ?? null
    let brokenAt = this.brokenAt
    if (brokenAt === undefined && this.anchor) {
      // The head may move on (this hub, or a CLI command on the same data), never back.
      const at = this.db.auditRowAt(this.anchor.seq)
      if (!at || at.hash !== this.anchor.hash) brokenAt = Math.min(head?.seq ?? 0, this.anchor.seq)
    }
    if (brokenAt === undefined && this.verifiedSeq > 0) {
      const at = this.db.auditRowAt(this.verifiedSeq)
      if (!at || at.hash !== this.verifiedHash) brokenAt = this.verifiedSeq
    }
    const out: AuditChainStatus = {
      ok: brokenAt === undefined,
      head,
      verified: { through: this.verifiedSeq, complete: this.verifiedSeq >= (head?.seq ?? 0) },
    }
    if (brokenAt !== undefined) out.brokenAt = brokenAt
    return out
  }

  /**
   * Writes a hub-signed checkpoint of the head to the log when it moved: kept outside the database, it lets
   * an operator spot a log that was cut back while the hub was not running.
   */
  checkpoint(hubId: string, key: KeyObject): void {
    const head = this.db.auditHead()
    if (!head) return
    const id = `${head.seq}:${head.hash}`
    if (id === this.lastCheckpoint) return
    this.lastCheckpoint = id
    const sig = signBytes(key, auditCheckpointPayload(hubId, head))
    this.log.info('audit checkpoint', { seq: head.seq, hash: head.hash, sig })
  }
}
