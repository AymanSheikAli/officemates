// Visually hidden list of every agent for screen readers: where they are and what they are doing, with a
// button that opens the same inspector a click on the character opens.

import { useCtl, useNow, useOffice } from '../app/context'
import {
  activeAgentMembers,
  isDozing,
  isPresent,
  liveMeetings,
  pendingApprovalFor,
  sortedAgents,
} from '../state/selectors'
import { stateLabel } from './format'

export function AgentList() {
  const ctl = useCtl()
  const now = useNow(ctl, 5000)
  const agents = useOffice((s) => sortedAgents(s))
  const meetings = useOffice((s) => liveMeetings(s))
  const present = useOffice((s) => new Map(sortedAgents(s).map((a) => [a.agentId, isPresent(s, a)])))
  const waiting = useOffice(
    (s) => new Map(sortedAgents(s).map((a) => [a.agentId, pendingApprovalFor(s, a.agentId)?.summary ?? ''])),
  )
  const machine = useOffice((s) => s.machines)
  const meetingOf = (id: string) => meetings.find((m) => activeAgentMembers(m).includes(id))?.topic
  return (
    <section class="sr-only" aria-label="Agents in the office">
      <h2>Agents</h2>
      <ul>
        {agents.map((a) => {
          const where = !present.get(a.agentId)
            ? 'not in the office'
            : meetingOf(a.agentId)
              ? `in the meeting ${meetingOf(a.agentId)}`
              : 'at their desk'
          const doing =
            a.status.activity && a.status.state === 'working'
              ? `, ${a.status.activity.kind} ${a.status.activity.label}`
              : ''
          const ask = waiting.get(a.agentId) ? `, waiting for approval: ${waiting.get(a.agentId)}` : ''
          return (
            <li key={a.agentId}>
              <button type="button" onClick={() => ctl.select(a.agentId)}>
                {a.name} on {machine.get(a.deviceId)?.name ?? 'unknown machine'},{' '}
                {stateLabel(a, isDozing(a, now))}
                {doing}, {where}
                {ask}
                {a.status.note ? `, note: ${a.status.note}` : ''}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
