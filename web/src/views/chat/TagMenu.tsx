// The list of agents that opens while a tag is typed.

import { useEffect, useRef } from 'preact/hooks'
import type { AgentInfo } from '../../../../src/shared/protocol'
import { useOffice } from '../../app/context'
import { describeAgent } from '../../chat/activity'
import { EVERYONE, type Suggestion } from '../../chat/mentions'
import { pendingApprovalFor } from '../../state/selectors'
import { Avatar } from '../../ui/Avatar'
import { count } from '../../ui/format'
import { Icon } from '../../ui/icons'

/** What goes into the text for a suggestion, without the "@". */
export const tagOf = (s: Suggestion): string => (s.kind === 'agent' ? s.tag : EVERYONE)

export const optionId = (menu: string, i: number): string => `${menu}-${i}`

function AgentOption(props: { agent: AgentInfo }) {
  const { agent } = props
  const machine = useOffice((s) => s.machines.get(agent.deviceId)?.name)
  const needs = useOffice((s) => pendingApprovalFor(s, agent.agentId) !== undefined)
  return (
    <>
      <Avatar agentId={agent.agentId} size="s" presence />
      <b>{agent.name}</b>
      <span class="hint">
        {machine ? `${machine} · ` : ''}
        {describeAgent(agent, needs)}
      </span>
    </>
  )
}

export function TagMenu(props: {
  id: string
  suggestions: readonly Suggestion[]
  active: number
  onActive(i: number): void
  onPick(s: Suggestion): void
}) {
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.children[props.active]?.scrollIntoView({ block: 'nearest' })
  }, [props.active])
  return (
    <div class="tag-menu" id={props.id} ref={list} role="listbox" aria-label="Agents to tag">
      {props.suggestions.map((s, i) => (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard works from the writing box, which keeps the focus
        // biome-ignore lint/a11y/useFocusableInteractive: same reason, the box points at the active option
        <div
          key={tagOf(s)}
          id={optionId(props.id, i)}
          class="option"
          role="option"
          aria-selected={i === props.active}
          onMouseMove={() => props.onActive(i)}
          // Pressing must not take the focus away from the writing box.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => props.onPick(s)}
        >
          {s.kind === 'agent' ? (
            <AgentOption agent={s.agent} />
          ) : (
            <>
              <span class="avatar s all">
                <Icon.at />
              </span>
              <b>everyone</b>
              <span class="hint">{count(s.count, 'agent')} online</span>
            </>
          )}
        </div>
      ))}
    </div>
  )
}
