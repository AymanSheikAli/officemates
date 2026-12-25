// The office: who is at which desk, and below it in words what everybody does right now.

import { useEffect, useRef } from 'preact/hooks'
import { type AgentInfo, LINK_PLATFORM } from '../../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../../app/context'
import { useSelect } from '../../app/observable'
import { describeAgent } from '../../chat/activity'
import {
  activeAgentMembers,
  isPresent,
  liveMeetings,
  pendingApprovalFor,
  sortedAgents,
} from '../../state/selectors'
import { Avatar } from '../../ui/Avatar'
import { count, span } from '../../ui/format'
import { Icon } from '../../ui/icons'

function Scene(props: { label: string }) {
  const ctl = useCtl()
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (!canvas.current) return undefined
    return ctl.attachOffice(canvas.current, (id) => {
      const s = ctl.store.get()
      const agent = s.agents.get(id)
      if (!agent) return { machine: '', doing: '' }
      return {
        machine: s.machines.get(agent.deviceId)?.name ?? '',
        doing: describeAgent(agent, pendingApprovalFor(s, id) !== undefined),
      }
    })
  }, [ctl])
  return <canvas ref={canvas} role="img" aria-label={props.label} />
}

function Doing(props: { agent: AgentInfo; now: number }) {
  const { agent } = props
  const ctl = useCtl()
  const id = agent.agentId
  const needs = useOffice((s) => pendingApprovalFor(s, id) !== undefined)
  const meeting = useOffice((s) => liveMeetings(s).find((m) => activeAgentMembers(m).includes(id))?.topic)
  const text = needs || !meeting ? describeAgent(agent, needs) : `In the meeting “${meeting}”`
  return (
    <li>
      <button
        type="button"
        class={needs ? 'needs' : undefined}
        onMouseEnter={() => ctl.point(id)}
        onMouseLeave={() => ctl.point(null)}
        onFocus={() => ctl.point(id)}
        onBlur={() => ctl.point(null)}
        onClick={() => ctl.openChat({ kind: 'agent', id })}
      >
        <Avatar agentId={id} size="s" presence />
        <b>{agent.name}</b>
        <span class="doing" title={text}>
          {text}
        </span>
        <time>{span(props.now - agent.status.since)}</time>
      </button>
    </li>
  )
}

export function OfficePane() {
  const ctl = useCtl()
  const now = useNow(10_000)
  const here = useOffice((s) => sortedAgents(s).filter((a) => isPresent(s, a)))
  const computers = useOffice(
    (s) =>
      new Set(
        here.filter((a) => s.machines.get(a.deviceId)?.platform !== LINK_PLATFORM).map((a) => a.deviceId),
      ).size,
  )
  const known = useOffice((s) => s.agents.size)
  const wide = useSelect(ctl.layout, (l) => l.size === 'wide')
  const sub =
    here.length === 0
      ? `Nobody is here ${known === 0 ? 'yet' : 'right now'}`
      : computers === 0
        ? count(here.length, 'agent')
        : `${count(here.length, 'agent')} on ${count(computers, 'computer')}`
  return (
    <aside class="office" aria-label="Office" tabIndex={-1}>
      <header>
        <div class="what">
          <h2>Office</h2>
          <p>{sub}</p>
        </div>
        <button
          type="button"
          class="btn icon quiet"
          title="Zoom out"
          aria-label="Zoom out"
          onClick={() => ctl.renderer?.zoom(1 / 1.25)}
        >
          <Icon.minus />
        </button>
        <button
          type="button"
          class="btn icon quiet"
          title="Zoom in"
          aria-label="Zoom in"
          onClick={() => ctl.renderer?.zoom(1.25)}
        >
          <Icon.plus />
        </button>
        <button
          type="button"
          class="btn icon quiet"
          title="Show the whole office"
          aria-label="Show the whole office"
          onClick={() => ctl.renderer?.fit()}
        >
          <Icon.fit />
        </button>
        <button
          type="button"
          class="btn icon quiet"
          title={wide ? 'Hide the office' : 'Back to the chat'}
          aria-label={wide ? 'Hide the office' : 'Back to the chat'}
          onClick={() => ctl.layout.toggleOffice(false)}
        >
          <Icon.close />
        </button>
      </header>
      <div class="scene">
        <Scene label={`${sub}. The list below says what everybody does.`} />
      </div>
      {here.length > 0 ? (
        <section class="right-now" aria-labelledby="right-now">
          <h3 id="right-now">Right now</h3>
          <ul>
            {here.map((a) => (
              <Doing key={a.agentId} agent={a} now={now} />
            ))}
          </ul>
        </section>
      ) : null}
    </aside>
  )
}
