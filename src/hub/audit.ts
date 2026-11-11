import { canonicalJson } from '../shared/canonical'
import { sha256Hex } from '../shared/crypto'

/** prev_hash of the first audit row. */
export const AUDIT_GENESIS = '0'.repeat(64)

export interface AuditEntry {
  seq: number
  ts: number
  actor: string
  action: string
  target: string | null
  detail: Record<string, unknown>
}

export interface AuditRecord extends AuditEntry {
  prevHash: string
  hash: string
}

/** hash = sha256(prev_hash + canonicalJson({seq, ts, actor, action, target, detail})) */
export function auditHash(prevHash: string, entry: AuditEntry): string {
  return sha256Hex(
    prevHash +
      canonicalJson({
        seq: entry.seq,
        ts: entry.ts,
        actor: entry.actor,
        action: entry.action,
        target: entry.target,
        detail: entry.detail,
      }),
  )
}

export interface ChainCheck {
  ok: boolean
  checked: number
  /** seq of the first row that does not verify. */
  brokenAt?: number
}

/** Rows must start at the first row of the log and be in ascending seq order. */
export function verifyAuditRows(rows: Iterable<AuditRecord>): ChainCheck {
  let prev = AUDIT_GENESIS
  let lastSeq = 0
  let checked = 0
  for (const row of rows) {
    if (row.seq <= lastSeq || row.prevHash !== prev || auditHash(prev, row) !== row.hash) {
      return { ok: false, checked, brokenAt: row.seq }
    }
    prev = row.hash
    lastSeq = row.seq
    checked++
  }
  return { ok: true, checked }
}
