// Why a message cannot go out as it is, and the shortest way to fix it.

import { LIMITS } from '../../../../src/shared/limits'
import { type AgentInfo, RECIPIENTS_MAX } from '../../../../src/shared/protocol'
import type { Obstacle } from '../../chat/compose'
import { tagName } from '../../chat/mentions'
import { Avatar } from '../../ui/Avatar'
import { Icon } from '../../ui/icons'

export function ObstacleLine(props: {
  problem: Obstacle
  agents: ReadonlyMap<string, AgentInfo>
  /** The agent that was meant. */
  onUse(agentId: string): void
}) {
  const { problem, agents } = props
  const use = (id: string, label: string) => (
    <button key={id} type="button" class="btn small" onClick={() => props.onUse(id)}>
      <Avatar agentId={id} size="s" />
      {label}
    </button>
  )
  switch (problem.kind) {
    case 'too-long':
      return (
        <Line>
          This is {problem.over.toLocaleString('en')} characters too long. A message can have{' '}
          {LIMITS.TEXT_MAX.toLocaleString('en')}.
        </Line>
      )
    case 'too-many':
      return (
        <Line>
          This would go to {problem.count} agents. A message can go to {RECIPIENTS_MAX}, so tag fewer.
        </Line>
      )
    case 'nobody':
      return <Line>Nobody is online. Tag an agent, and it gets this when it is back.</Line>
    case 'shared':
      return (
        <Line>
          {problem.ids.length} agents are called {problem.name}. Which one?
          {problem.ids.map((id) => use(id, agents.get(id)?.handle ?? id))}
        </Line>
      )
    case 'unknown': {
      const near = problem.closest ? agents.get(problem.closest) : undefined
      return (
        <Line>
          Nobody here is called {problem.name}.
          {near ? use(near.agentId, `Use @${tagName(near, agents.values())}`) : null}
          <span class="hint">Send again to send it as it is.</span>
        </Line>
      )
    }
  }
}

function Line(props: { children: preact.ComponentChildren }) {
  return (
    <div class="obstacle" role="alert">
      <Icon.alert />
      <span>{props.children}</span>
    </div>
  )
}
