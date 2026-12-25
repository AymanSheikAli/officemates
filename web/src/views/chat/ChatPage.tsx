// The four kinds of chat: the team, one agent, what agents tell each other, and a meeting.

import type { ComponentChildren } from 'preact'
import { LINK_PLATFORM, type MachineInfo } from '../../../../src/shared/protocol'
import { useCtl, useNames, useOffice } from '../../app/context'
import { describeAgent, nameList } from '../../chat/activity'
import { tagName } from '../../chat/mentions'
import type { ChatView } from '../../chat/views'
import type { OfficeState } from '../../state/reducer'
import { isPresent, pendingApprovalFor, pendingApprovals } from '../../state/selectors'
import { Avatar } from '../../ui/Avatar'
import { count } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { START_THERE } from '../connect/ConnectComputer'
import { PageHeader } from '../shell/PageHeader'
import { useTagName } from './AgentName'
import { ApprovalCard } from './Approval'
import { Composer, hintFor } from './Composer'
import { MeetingChat } from './MeetingChat'
import { Stream } from './Stream'
import { Waiting } from './Waiting'

export function ChatPage(props: { view: ChatView }) {
  switch (props.view.kind) {
    case 'team':
      return <TeamChat />
    case 'agent':
      return <AgentChat id={props.view.id} />
    case 'talk':
      return <AgentTalk />
    case 'meeting':
      return <MeetingChat id={props.view.id} />
  }
}

/** The next decision, right above the writing box where nobody misses it. */
function Pinned(props: { agentId?: string }) {
  const waiting = useOffice((s) =>
    pendingApprovals(s).filter((a) => !props.agentId || a.agentId === props.agentId),
  )
  const next = waiting[0]
  if (!next) return null
  return (
    <div class="pinned">
      {waiting.length > 1 ? (
        <p class="more">
          1 of {waiting.length} waiting. <a href="#/needs-you">Show all</a>
        </p>
      ) : null}
      <ApprovalCard key={next.approvalId} approval={next} />
    </div>
  )
}

export function EmptyChat(props: { icon: ComponentChildren; title: string; children?: ComponentChildren }) {
  return (
    <div class="empty">
      {props.icon}
      <h2>{props.title}</h2>
      {props.children}
    </div>
  )
}

const TEAM: ChatView = { kind: 'team' }

function TeamChat() {
  const online = useOffice((s) => [...s.agents.values()].filter((a) => isPresent(s, a)).length)
  const total = useOffice((s) => s.agents.size)
  const computers = useOffice((s) => connectedComputers(s).length)
  return (
    <section class="chat" aria-label="Team chat">
      <PageHeader
        title="Team chat"
        sub={
          total === 0
            ? computers === 0
              ? 'Nobody is connected yet'
              : `${count(computers, 'computer')} connected`
            : online === 0
              ? 'Nobody is online'
              : `You and ${count(online, 'agent')} online`
        }
      />
      <Stream view={TEAM} empty={total === 0 ? <NoAgents /> : online === 0 ? <AllAway /> : <FirstWords />}>
        <Waiting view={TEAM} />
      </Stream>
      <Pinned />
      {total === 0 ? null : (
        <Composer view={TEAM} label={online === 0 ? 'Type @ and a name' : 'Message all, or @ a name'} />
      )}
    </section>
  )
}

/** Computers that are connected right now. Another app counts as an agent. */
const connectedComputers = (s: OfficeState): MachineInfo[] =>
  [...s.machines.values()].filter((m) => m.status === 'approved' && m.online && m.platform !== LINK_PLATFORM)

function NoAgents() {
  const ctl = useCtl()
  const computers = useOffice((s) => connectedComputers(s).map((m) => m.name))
  if (computers.length > 0)
    return (
      <EmptyChat
        icon={<Icon.plug />}
        title={`${nameList(computers, 3)} ${computers.length === 1 ? 'is' : 'are'} connected.`}
      >
        <p>{START_THERE}</p>
        <button type="button" class="btn" onClick={() => ctl.open({ kind: 'connect', way: null })}>
          Connect another computer or app
        </button>
      </EmptyChat>
    )
  return (
    <EmptyChat icon={<Icon.plug />} title="Connect your first AI">
      <p>
        Every AI you connect gets a desk in the office and answers you here, whichever computer it runs on.
      </p>
      <button type="button" class="btn primary" onClick={() => ctl.open({ kind: 'connect', way: null })}>
        <Icon.plus />
        Connect an AI
      </button>
    </EmptyChat>
  )
}

function AllAway() {
  /** Every agent there is, when all of them are connected apps: those only come when they are told to. */
  const apps = useOffice((s) => {
    const agents = [...s.agents.values()]
    return agents.every((a) => s.machines.get(a.deviceId)?.platform === LINK_PLATFORM)
      ? agents.map((a) => a.name)
      : []
  })
  if (apps.length > 0)
    return (
      <EmptyChat icon={<Icon.chat />} title="Nobody is online">
        {apps.length === 1 ? (
          <p>{apps[0]} is not listening. Write “Join the office.” in it, and it shows up here.</p>
        ) : (
          <p>
            {nameList(apps, 3)} are not listening. Write “Join the office.” in one of them, and it shows up
            here.
          </p>
        )}
      </EmptyChat>
    )
  return (
    <EmptyChat icon={<Icon.chat />} title="Nobody is online">
      <p>
        Start Claude Code on a connected computer, and it takes its desk here. A message with @ and a name
        waits until that agent is back.
      </p>
    </EmptyChat>
  )
}

function FirstWords() {
  const ctl = useCtl()
  const names = useNames()
  const first = names[0]
  const ideas = [
    'What are you working on right now?',
    ...(first ? [`@${tagName(first, names)} give me a short summary of this project`] : []),
    'Is anybody stuck?',
  ]
  return (
    <EmptyChat icon={<Icon.chat />} title="Say something to your AIs">
      <p>A message goes to everyone. Start with @ and a name to write to one of them.</p>
      <div class="ideas">
        {ideas.map((text) => (
          <button key={text} type="button" class="btn" onClick={() => ctl.write(TEAM, { text })}>
            {text}
          </button>
        ))}
      </div>
    </EmptyChat>
  )
}

function AgentChat(props: { id: string }) {
  const ctl = useCtl()
  const agent = useOffice((s) => s.agents.get(props.id))
  const machine =
    useOffice((s) => (agent ? s.machines.get(agent.deviceId)?.name : undefined)) ?? 'its computer'
  const needs = useOffice((s) => pendingApprovalFor(s, props.id) !== undefined)
  const tag = useTagName()(props.id)
  const view: ChatView = { kind: 'agent', id: props.id }
  if (!agent)
    return (
      <section class="chat" aria-label="An agent that is gone">
        <PageHeader title="Not in the office" />
        <Stream view={view} empty={<EmptyChat icon={<Icon.chat />} title="This agent is gone" />} />
        <p class="read-only">It is not in the office any more, so it cannot get messages.</p>
      </section>
    )
  return (
    <section class="chat" aria-label={`Chat with ${agent.name}`}>
      <PageHeader
        title={agent.name}
        face={<Avatar agentId={agent.agentId} presence />}
        sub={`${describeAgent(agent, needs)} · ${machine}`}
      >
        <button
          type="button"
          class="btn quiet"
          onClick={() => ctl.open({ kind: 'agent', id: agent.agentId })}
        >
          <Icon.info />
          <span class="wide-only">Details</span>
        </button>
      </PageHeader>
      <Stream
        view={view}
        empty={
          <EmptyChat icon={<Avatar agentId={agent.agentId} size="l" />} title={`Write to ${tag}`}>
            <p>
              {agent.role ? `${agent.role}. ` : ''}It runs on {machine}
              {agent.cwd ? (
                <>
                  {' '}
                  in <code>{agent.cwd}</code>
                </>
              ) : null}
              .
            </p>
          </EmptyChat>
        }
      >
        <Waiting view={view} />
      </Stream>
      <Pinned agentId={agent.agentId} />
      <Composer
        view={view}
        label={`Message ${tag}`}
        hint={agent.online ? hintFor([tag]) : 'Message for when it is back'}
      />
    </section>
  )
}

const TALK: ChatView = { kind: 'talk' }

function AgentTalk() {
  return (
    <section class="chat" aria-label="Agent talk">
      <PageHeader title="Agent talk" sub="What your AIs write to each other" />
      <Stream
        view={TALK}
        empty={
          <EmptyChat icon={<Icon.talk />} title="They have not talked yet">
            <p>When one AI asks another for something, you can read it here.</p>
          </EmptyChat>
        }
      />
      <p class="read-only">
        You are reading along. To join in, tag an agent in the <a href="#/">team chat</a>.
      </p>
    </section>
  )
}
