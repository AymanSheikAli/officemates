// The line above the writing box that says who gets the message.

import type { AgentInfo } from '../../../../src/shared/protocol'
import type { Audience } from '../../chat/mentions'
import type { ChatView } from '../../chat/views'
import { Avatar } from '../../ui/Avatar'
import { count } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { AgentName, useTagName } from './AgentName'

/** Chips shown by name; more become a number. */
const NAMED = 5

export function Recipients(props: {
  view: ChatView
  audience: Audience
  agents: ReadonlyMap<string, AgentInfo>
  /** Takes one out, or all of them. */
  onRemove(ids: readonly string[]): void
}) {
  const { audience, view } = props
  const tagOf = useTagName()
  const ids = view.kind === 'agent' ? audience.ids.filter((id) => id !== view.id) : audience.ids
  if (audience.everyone)
    return (
      <div class="recipients">
        <span class="label">To</span>
        <span class="chip">Everyone</span>
        <span class="hint">
          {audience.ids.length === 0 ? 'nobody is online' : `${count(audience.ids.length, 'agent')} online`}
        </span>
      </div>
    )
  if (ids.length === 0) return null
  const names = ids.map(tagOf)
  return (
    <div class="recipients">
      <span class="label">{view.kind === 'agent' ? 'Also to' : 'To'}</span>
      {ids.length > NAMED ? (
        <span class="chip" title={names.join(', ')}>
          {ids.length} agents
          <button type="button" aria-label="Remove them all" onClick={() => props.onRemove(ids)}>
            <Icon.close />
          </button>
        </span>
      ) : (
        ids.map((id, i) => (
          <span key={id} class={`chip${props.agents.get(id)?.online ? '' : ' off'}`}>
            <Avatar agentId={id} size="s" />
            <span class="name">
              <AgentName id={id} />
            </span>
            {props.agents.get(id)?.online ? null : <span class="hint">offline</span>}
            <button type="button" aria-label={`Remove ${names[i]}`} onClick={() => props.onRemove([id])}>
              <Icon.close />
            </button>
          </span>
        ))
      )}
    </div>
  )
}
