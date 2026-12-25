// Under the last message: who still owes an answer, and what is going on with each.

import { useCtl, useNow, useOffice } from '../../app/context'
import type { ChatView } from '../../chat/views'
import { isTeamMessage } from '../../chat/views'
import { type Waiting as Line, waitingFor } from '../../chat/waiting'
import { pendingApprovalFor } from '../../state/selectors'
import { Avatar } from '../../ui/Avatar'
import { AgentName } from './AgentName'

/** Lines shown; the rest becomes a number. */
const SHOWN = 4

/** What the person can do something about comes first. */
const RANK: Record<Line['state'], number> = {
  approval: 0,
  asleep: 1,
  old: 2,
  stopped: 3,
  silent: 4,
  offline: 5,
  coming: 6,
  working: 7,
}

export function Waiting(props: { view: ChatView }) {
  const ctl = useCtl()
  const now = useNow()
  const state = useOffice((s) => ({
    messages: s.messages,
    agents: s.agents,
    machines: s.machines,
    a: s.approvals,
  }))
  const lines = waitingFor({
    view: props.view,
    messages: state.messages.filter(isTeamMessage),
    agents: state.agents,
    machines: state.machines,
    needsApproval: (id) => pendingApprovalFor(ctl.store.get(), id) !== undefined,
    now,
  }).sort((a, b) => RANK[a.state] - RANK[b.state])
  if (lines.length === 0) return null
  const rest = lines.length - SHOWN
  const shown = rest > 1 ? lines.slice(0, SHOWN) : lines
  return (
    <ul class="still-to-answer" aria-label="Still to answer">
      {shown.map((l) => (
        <li key={l.agentId} class={`wait-${l.state}`}>
          <Avatar agentId={l.agentId} size="s" />
          <span>
            <b>
              <AgentName id={l.agentId} />
            </b>{' '}
            {l.text}
            {l.state === 'working' ? <i class="dots" aria-hidden="true" /> : null}
          </span>
        </li>
      ))}
      {rest > 1 ? <li class="rest">and {rest} more</li> : null}
    </ul>
  )
}
