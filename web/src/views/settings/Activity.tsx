// What happened in the office and who did it. Every entry carries a check value over the one before, so the
// hub notices when somebody changed the log.

import { useState } from 'preact/hooks'
import { useCtl, useNames } from '../../app/context'
import type { AuditRow } from '../../net/api'
import { fullTime } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { actorOf, inWords, type NameOf } from './audit-words'
import { useLoad } from './useLoad'

const PAGE = 100

function Entry(props: { row: AuditRow; nameOf: NameOf }) {
  const { row } = props
  const detail = Object.entries(row.detail)
  return (
    <li>
      <details>
        <summary>
          <time>{fullTime(row.ts)}</time>
          <span class="what">{inWords(row, props.nameOf)}</span>
          <span class="hint">{actorOf(row)}</span>
        </summary>
        <dl class="facts">
          <div>
            <dt>Kind</dt>
            <dd>
              <code>{row.action}</code>
            </dd>
          </div>
          {row.target ? (
            <div>
              <dt>On</dt>
              <dd>
                <code>{row.target}</code>
              </dd>
            </div>
          ) : null}
          {detail.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>
                <code>{typeof v === 'string' ? v : JSON.stringify(v)}</code>
              </dd>
            </div>
          ))}
          <div>
            <dt>Entry</dt>
            <dd>{row.seq}</dd>
          </div>
        </dl>
      </details>
    </li>
  )
}

export function Activity() {
  const ctl = useCtl()
  const { data, error, reload } = useLoad(() => ctl.api.audit(undefined, PAGE))
  const [older, setOlder] = useState<AuditRow[]>([])
  const [end, setEnd] = useState(false)
  const names = useNames()
  const nameOf: NameOf = (id) => names.find((n) => n.agentId === id)?.name
  const rows = [...(data?.rows ?? []), ...older]
  const last = rows[rows.length - 1]
  const more = async () => {
    const r = await ctl.api.audit(last?.seq, PAGE)
    if (!r.ok || !r.data) return ctl.toast('error', r.error ?? 'Older entries could not be loaded.')
    setOlder([...older, ...r.data.rows])
    setEnd(r.data.rows.length < PAGE)
  }
  return (
    <>
      {error ? <p class="problem">{error}</p> : null}
      {data ? (
        <div class="section-head">
          <p class={data.chainOk ? 'good' : 'problem'} role="status">
            {data.chainOk ? <Icon.check /> : <Icon.alert />}
            {data.chainOk
              ? 'The log is complete and nobody changed it.'
              : `Entry ${data.brokenAt ?? ''} does not fit the one before. Somebody changed the log.`}
          </p>
          <button
            type="button"
            class="btn small"
            onClick={() => {
              setOlder([])
              setEnd(false)
              void reload()
            }}
          >
            <Icon.refresh />
            Refresh
          </button>
        </div>
      ) : null}
      <ol class="log">
        {rows.map((r) => (
          <Entry key={r.seq} row={r} nameOf={nameOf} />
        ))}
      </ol>
      {rows.length >= PAGE && !end ? (
        <button type="button" class="btn" onClick={() => void more()}>
          Show older entries
        </button>
      ) : null}
    </>
  )
}
