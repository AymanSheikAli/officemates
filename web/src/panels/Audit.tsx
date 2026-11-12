// Audit log with hash-chain status.

import { useEffect, useState } from 'preact/hooks'
import { useCtl } from '../app/context'
import type { AuditRow } from '../net/api'
import { IconRefresh } from './icons'

function detailText(d: Record<string, unknown>): string {
  const s = JSON.stringify(d)
  return s === '{}' ? '' : s.length > 160 ? `${s.slice(0, 157)}…` : s
}

export function AuditTab() {
  const ctl = useCtl()
  const [rows, setRows] = useState<AuditRow[]>([])
  const [chain, setChain] = useState<{ ok: boolean; brokenAt?: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [more, setMore] = useState(true)
  const load = async (before?: number) => {
    setBusy(true)
    const r = await ctl.api.audit(before)
    setBusy(false)
    if (!r.ok || !r.data) {
      setError(r.error ?? 'Could not load the audit log')
      return
    }
    setError(null)
    setChain({ ok: r.data.chainOk, ...(r.data.brokenAt !== undefined ? { brokenAt: r.data.brokenAt } : {}) })
    setRows(before === undefined ? r.data.rows : [...rows, ...r.data.rows])
    setMore(r.data.rows.length >= 100)
  }
  useEffect(() => {
    void load()
  }, [])
  const last = rows[rows.length - 1]
  return (
    <>
      {chain && (
        <div class={`chain ${chain.ok ? 'ok' : 'bad'}`} role="status">
          {chain.ok
            ? '✓ Hash chain verified: no entry was changed or removed.'
            : `✗ Hash chain broken at entry #${chain.brokenAt ?? '?'}: the log was edited.`}
          <span style={{ flex: 1 }} />
          <button
            type="button"
            class="btn small icon ghost"
            aria-label="Refresh"
            disabled={busy}
            onClick={() => load()}
          >
            <IconRefresh />
          </button>
        </div>
      )}
      {error && <div class="empty">{error}</div>}
      {rows.length > 0 && (
        <table class="audit">
          <thead>
            <tr>
              <th>#</th>
              <th>When</th>
              <th>Who</th>
              <th>What</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.seq}>
                <td>{r.seq}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {new Date(r.ts).toLocaleString([], {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </td>
                <td>{r.actor}</td>
                <td>
                  <b>{r.action}</b>
                  {r.target ? (
                    <div class="mono" style={{ fontSize: '10.5px', wordBreak: 'break-all' }}>
                      {r.target}
                    </div>
                  ) : null}
                  {detailText(r.detail) ? (
                    <div
                      class="mono"
                      style={{ fontSize: '10.5px', color: 'var(--muted)', wordBreak: 'break-all' }}
                    >
                      {detailText(r.detail)}
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {more && last && (
        <div class="row" style={{ marginTop: '10px', justifyContent: 'center' }}>
          <button type="button" class="btn small" disabled={busy} onClick={() => load(last.seq)}>
            Load older entries
          </button>
        </div>
      )}
    </>
  )
}
