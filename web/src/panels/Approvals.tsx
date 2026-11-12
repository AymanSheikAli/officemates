// Approvals: what each agent wants to run, why it was flagged, Allow / Deny for blocking requests.

import { useState } from 'preact/hooks'
import type { Approval } from '../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../app/context'
import { pendingApprovals, settledApprovals } from '../state/selectors'
import { ago, clockTime } from './format'

function ApprovalItem(props: { a: Approval }) {
  const ctl = useCtl()
  const now = useNow(ctl)
  const agent = useOffice((s) => s.agents.get(props.a.agentId))
  const [sent, setSent] = useState<'allow' | 'deny' | null>(null)
  const a = props.a
  const pending = a.status === 'pending'
  const left = a.expiresAt - now
  const decide = (d: 'allow' | 'deny') => {
    if (ctl.decide(a.approvalId, d)) setSent(d)
  }
  return (
    <div class={`item${pending ? ' warn' : ''}`}>
      <div class="top">
        <span class={`pill ${a.status}`}>{a.status}</span>
        <span class="title">{agent?.handle ?? 'agent'}</span>
        <span class="sp" style={{ flex: 1 }} />
        <span class="tag">{a.tool}</span>
      </div>
      <div style={{ marginTop: '8px', fontSize: '13px', fontWeight: 650 }}>{a.summary}</div>
      {a.detail ? <pre class="detail">{a.detail}</pre> : null}
      {a.reasons.length > 0 && (
        <ul class="reasons">
          {a.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      <div class="meta">
        <span>asked {clockTime(a.createdAt)}</span>
        {pending ? (
          <span>{left > 0 ? `expires in ${Math.ceil(left / 60000)} min` : 'expiring'}</span>
        ) : a.decidedAt ? (
          <span>decided {ago(now - a.decidedAt)}</span>
        ) : null}
        {a.kind === 'terminal' ? <span>answered in the agent's terminal</span> : null}
      </div>
      {pending && a.kind === 'blocking' && (
        <div class="actions">
          <button type="button" class="btn go" disabled={sent !== null} onClick={() => decide('allow')}>
            {sent === 'allow' ? 'Allowing…' : 'Allow'}
          </button>
          <button type="button" class="btn stop" disabled={sent !== null} onClick={() => decide('deny')}>
            {sent === 'deny' ? 'Denying…' : 'Deny'}
          </button>
        </div>
      )}
    </div>
  )
}

export function ApprovalsTab() {
  const pending = useOffice((s) => pendingApprovals(s))
  const settled = useOffice((s) => settledApprovals(s).slice(0, 30))
  return (
    <>
      <div class="section-h">Waiting for you</div>
      {pending.length === 0 ? (
        <div class="empty">Nothing needs approval right now.</div>
      ) : (
        <div class="list">
          {pending.map((a) => (
            <ApprovalItem key={a.approvalId} a={a} />
          ))}
        </div>
      )}
      {settled.length > 0 && (
        <>
          <div class="section-h" style={{ marginTop: '18px' }}>
            Recent decisions
          </div>
          <div class="list">
            {settled.map((a) => (
              <ApprovalItem key={a.approvalId} a={a} />
            ))}
          </div>
        </>
      )}
    </>
  )
}
