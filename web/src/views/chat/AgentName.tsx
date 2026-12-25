import { useNames } from '../../app/context'
import { tagName } from '../../chat/mentions'

/** What to call an agent where it matters which one is meant: with its computer when the name is shared. */
export function useTagName(): (agentId: string) => string {
  const names = useNames()
  return (id) => {
    const agent = names.find((n) => n.agentId === id)
    return agent ? tagName(agent, names) : 'an agent that is gone'
  }
}

/** The same on screen, with the computer in quieter text. */
export function AgentName(props: { id: string }) {
  const [name, machine] = useTagName()(props.id).split('@')
  return (
    <>
      {name}
      {machine ? <span class="at">@{machine}</span> : null}
    </>
  )
}
