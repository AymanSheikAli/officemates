// Everything that waits for the person, in one place, and what was decided lately.

import type { UiMessage } from '../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../app/context'
import { isTeamMessage } from '../chat/views'
import { needsYou, settledApprovals } from '../state/selectors'
import { Avatar } from '../ui/Avatar'
import { ago } from '../ui/format'
import { Icon } from '../ui/icons'
import { ApprovalCard } from './chat/Approval'
import { DecisionLine } from './chat/Event'
import { Markdown } from './chat/Markdown'
import { LetIn } from './connect/ConnectComputer'
import { PageHeader } from './shell/PageHeader'

const DECISIONS = 20

function Question(props: { m: UiMessage; now: number }) {
  const ctl = useCtl()
  const { m } = props
  const id = m.from.kind === 'agent' ? m.from.agentId : ''
  const name = useOffice((s) => s.agents.get(id)?.name) ?? m.fromLabel
  return (
    <article class="question">
      <header>
        <Avatar agentId={id} />
        <b>{name}</b>
        <time>{ago(props.now - m.ts)}</time>
      </header>
      <Markdown text={m.text} />
      <button
        type="button"
        class="btn primary"
        onClick={() =>
          ctl.write(isTeamMessage(m) ? { kind: 'team' } : { kind: 'agent', id }, {
            replyTo: m.id,
            keep: [id],
          })
        }
      >
        <Icon.reply />
        Answer
      </button>
    </article>
  )
}

export function NeedsYouPage() {
  const now = useNow(10_000)
  const { approvals, machines, questions, count } = useOffice((s) => needsYou(s, now))
  const settled = useOffice((s) => settledApprovals(s).slice(0, DECISIONS))
  return (
    <section class="page" aria-label="Needs you">
      <PageHeader title="Needs you" sub={count === 0 ? 'Nothing waits for you' : undefined} />
      <div class="page-body">
        <div class="column">
          {count === 0 ? (
            <div class="empty">
              <Icon.check />
              <h2>All done</h2>
              <p>When an AI needs a decision or an answer from you, it shows up here.</p>
            </div>
          ) : null}
          {machines.map((m) => (
            <div key={m.deviceId} class="card">
              <LetIn machine={m} />
            </div>
          ))}
          {approvals.map((a) => (
            <ApprovalCard key={a.approvalId} approval={a} />
          ))}
          {questions.map((m) => (
            <Question key={m.id} m={m} now={now} />
          ))}
          {settled.length > 0 ? (
            <section class="decided" aria-labelledby="decided">
              <h2 id="decided">Decided lately</h2>
              <ol class="rows">
                {settled.map((a) => (
                  <DecisionLine
                    key={a.approvalId}
                    approval={a}
                    at={a.decidedAt ?? a.createdAt}
                    rowKey={a.approvalId}
                  />
                ))}
              </ol>
            </section>
          ) : null}
        </div>
      </div>
    </section>
  )
}
