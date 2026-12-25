// Everything the person can open: the chats, what waits for them, and the settings.

import type { ComponentChildren } from 'preact'
import { useMemo } from 'preact/hooks'
import {
  type AgentInfo,
  LINK_PLATFORM,
  type MachineInfo,
  type Meeting,
} from '../../../../src/shared/protocol'
import { useCtl, useNow, useOffice, usePage } from '../../app/context'
import type { Controller } from '../../app/controller'
import { useSelect } from '../../app/observable'
import { type Page, pageHash, pageKey } from '../../app/router'
import { describeAgent } from '../../chat/activity'
import { isLive, isPresent, needsYou, pendingApprovalFor, sortedAgents } from '../../state/selectors'
import { countUnread, type Unread } from '../../state/unread'
import { Avatar } from '../../ui/Avatar'
import { count } from '../../ui/format'
import { Icon } from '../../ui/icons'

/** Meetings that are over, newest first; older ones are in the history of the chat. */
const ENDED_SHOWN = 20

/** A link out of the list. The page is opened here, because the list may have to close first. */
const linkTo = (ctl: Controller, page: Page) => ({
  href: pageHash(page),
  onClick: (e: MouseEvent) => {
    // Another tab or window is up to the browser.
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    ctl.show(page)
  },
})

function NavItem(props: {
  page: Page
  icon: ComponentChildren
  label: string
  title?: string | undefined
  class?: string
  /** A number, or a dot for "something new". */
  badge?: number | 'dot' | undefined
  badgeLabel?: string
  children?: ComponentChildren
}) {
  const ctl = useCtl()
  const here = pageKey(usePage()) === pageKey(props.page)
  const { badge } = props
  return (
    <li>
      <a
        class={`nav${props.class ? ` ${props.class}` : ''}${badge ? ' fresh' : ''}`}
        {...linkTo(ctl, props.page)}
        title={props.title}
        aria-current={here ? 'page' : undefined}
      >
        {props.icon}
        <span class="label">{props.label}</span>
        {props.children}
        {badge === 'dot' ? <span class="new-dot" role="img" aria-label="Something new" /> : null}
        {typeof badge === 'number' && badge > 0 ? (
          <span class="badge">
            {badge > 99 ? '99+' : badge}
            <span class="sr-only"> {props.badgeLabel ?? 'unread'}</span>
          </span>
        ) : null}
      </a>
    </li>
  )
}

function AgentItem(props: { agent: AgentInfo; unread: Unread }) {
  const { agent } = props
  const needs = useOffice((s) => pendingApprovalFor(s, agent.agentId) !== undefined)
  return (
    <NavItem
      page={{ kind: 'chat', view: { kind: 'agent', id: agent.agentId } }}
      icon={<Avatar agentId={agent.agentId} size="s" presence />}
      label={agent.name}
      title={describeAgent(agent, needs)}
      badge={props.unread.byAgent.get(agent.agentId)}
    >
      {needs ? (
        <span class="needs-mark" role="img" aria-label="Needs your approval">
          !
        </span>
      ) : null}
    </NavItem>
  )
}

interface Group {
  machine: MachineInfo | undefined
  agents: AgentInfo[]
}

function group(agents: readonly AgentInfo[], machines: ReadonlyMap<string, MachineInfo>): Group[] {
  const groups = new Map<string, Group>()
  for (const a of agents) {
    const g = groups.get(a.deviceId) ?? { machine: machines.get(a.deviceId), agents: [] }
    g.agents.push(a)
    groups.set(a.deviceId, g)
  }
  return [...groups.values()]
}

function machineLabel(m: MachineInfo | undefined): string {
  return m?.platform === LINK_PLATFORM ? 'Connected apps' : (m?.name ?? 'Another computer')
}

function Agents(props: { unread: Unread }) {
  const agents = useOffice(sortedAgents)
  const here = useOffice((s) => sortedAgents(s).filter((a) => isPresent(s, a)))
  const machines = useOffice((s) => s.machines)
  const away = agents.filter((a) => !here.includes(a))
  const groups = group(here, machines)
  return (
    <section aria-labelledby="nav-agents">
      <h2 id="nav-agents">Agents</h2>
      {agents.length === 0 ? <p class="none">None yet</p> : null}
      {groups.map((g) => (
        <div key={g.machine?.deviceId ?? ''} class="group">
          {groups.length > 1 ? <h3>{machineLabel(g.machine)}</h3> : null}
          <ul>
            {g.agents.map((a) => (
              <AgentItem key={a.agentId} agent={a} unread={props.unread} />
            ))}
          </ul>
        </div>
      ))}
      {away.length > 0 ? (
        <details open={here.length === 0}>
          <summary>
            <Icon.chevron />
            Offline ({away.length})
          </summary>
          <ul>
            {away.map((a) => (
              <AgentItem key={a.agentId} agent={a} unread={props.unread} />
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  )
}

function MeetingItem(props: { meeting: Meeting; unread: Unread }) {
  const { meeting } = props
  const live = isLive(meeting)
  return (
    <NavItem
      page={{ kind: 'chat', view: { kind: 'meeting', id: meeting.meetingId } }}
      icon={<Icon.meeting />}
      label={meeting.topic}
      title={meeting.topic}
      class={live ? 'live' : 'over'}
      badge={props.unread.meetings.has(meeting.meetingId) ? 'dot' : undefined}
    />
  )
}

function Meetings(props: { unread: Unread }) {
  const ctl = useCtl()
  const meetings = useOffice((s) => [...s.meetings.values()])
  const anyone = useOffice((s) => s.agents.size > 0)
  const newest = meetings.sort((a, b) => b.createdAt - a.createdAt)
  const live = newest.filter(isLive)
  const over = newest.filter((m) => !isLive(m)).slice(0, ENDED_SHOWN)
  if (!anyone && newest.length === 0) return null
  return (
    <section aria-labelledby="nav-meetings">
      <h2 id="nav-meetings">
        Meetings
        <button
          type="button"
          class="btn icon small quiet"
          title="Start a meeting"
          aria-label="Start a meeting"
          onClick={() => ctl.open({ kind: 'meeting', invite: [] })}
        >
          <Icon.plus />
        </button>
      </h2>
      {live.length > 0 ? (
        <ul>
          {live.map((m) => (
            <MeetingItem key={m.meetingId} meeting={m} unread={props.unread} />
          ))}
        </ul>
      ) : null}
      {over.length > 0 ? (
        <details>
          <summary>
            <Icon.chevron />
            Earlier ({over.length})
          </summary>
          <ul>
            {over.map((m) => (
              <MeetingItem key={m.meetingId} meeting={m} unread={props.unread} />
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  )
}

function Footer() {
  const ctl = useCtl()
  const paused = useOffice((s) => s.policy?.paused === true)
  const theme = useSelect(ctl.theme, (t) => t.theme)
  return (
    <footer>
      <button type="button" class="btn primary" onClick={() => ctl.open({ kind: 'connect', way: null })}>
        <Icon.plus />
        Connect an AI
      </button>
      <div class="tools">
        <button type="button" class="btn quiet" aria-pressed={paused} onClick={() => ctl.pause(!paused)}>
          {paused ? <Icon.play /> : <Icon.pause />}
          {paused ? 'Resume' : 'Pause'}
        </button>
        <a class="btn quiet" {...linkTo(ctl, { kind: 'settings', tab: 'computers' })}>
          <Icon.settings />
          Settings
        </a>
        <button
          type="button"
          class="btn icon quiet"
          title={theme === 'day' ? 'Night colors' : 'Day colors'}
          aria-label={theme === 'day' ? 'Night colors' : 'Day colors'}
          onClick={() => ctl.theme.choose(theme === 'day' ? 'night' : 'day')}
        >
          {theme === 'day' ? <Icon.moon /> : <Icon.sun />}
        </button>
      </div>
    </footer>
  )
}

/** "4 things need you" */
export const needsYouWords = (n: number): string => `${count(n, 'thing')} ${n === 1 ? 'needs' : 'need'} you`

/** The number of things that wait for the person; renewed often enough for a question to grow old. */
export function useNeedsYou(): number {
  const now = useNow(60_000)
  return useOffice((s) => needsYou(s, now).count)
}

export function useUnread(): Unread {
  const ctl = useCtl()
  const marks = useSelect(ctl.reads, (r) => r.marks)
  const messages = useOffice((s) => s.messages)
  return useMemo(() => countUnread(messages, marks), [messages, marks])
}

export function Sidebar() {
  const name = useOffice((s) => s.hub?.name ?? 'Officemates')
  const demo = useOffice((s) => s.demo)
  const waiting = useNeedsYou()
  const unread = useUnread()
  return (
    <nav class="sidebar" aria-label="Chats and settings" tabIndex={-1}>
      <div class="brand">
        <img src="./favicon.svg" alt="" width="28" height="28" />
        <b title={name}>{name}</b>
        {demo ? <span class="tag-demo">Demo</span> : null}
      </div>
      <div class="lists">
        <ul>
          <NavItem
            page={{ kind: 'chat', view: { kind: 'team' } }}
            icon={<Icon.chat />}
            label="Team chat"
            badge={unread.team}
          />
          {waiting > 0 ? (
            <NavItem
              page={{ kind: 'needs-you' }}
              icon={<Icon.alert />}
              label="Needs you"
              class="needs"
              badge={waiting}
              badgeLabel={waiting === 1 ? 'thing' : 'things'}
            />
          ) : null}
        </ul>
        <Agents unread={unread} />
        <Meetings unread={unread} />
        <section aria-label="Between the agents">
          <ul>
            <NavItem
              page={{ kind: 'chat', view: { kind: 'talk' } }}
              icon={<Icon.talk />}
              label="Agent talk"
              title="What your AIs write to each other"
              badge={unread.talk ? 'dot' : undefined}
            />
          </ul>
        </section>
      </div>
      <Footer />
    </nav>
  )
}
