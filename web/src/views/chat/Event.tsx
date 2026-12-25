// Quiet lines between messages: decisions, meetings, and that agents talked to each other.

import { noticeForPeople } from '../../../../src/shared/operator-name'
import type { Approval, Meeting, UiMessage } from '../../../../src/shared/protocol'
import { useCtl, useOffice } from '../../app/context'
import { nameList } from '../../chat/activity'
import { describeApproval, outcomeOf, signOf } from '../../chat/approval'
import type { Row } from '../../chat/stream'
import { Faces } from '../../ui/Avatar'
import { clockTime, count } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { ApprovalFields } from './Approval'
import { Markdown } from './Markdown'

/** Something the hub says itself. */
export function NoticeLine(props: { m: UiMessage }) {
  return (
    <li class="event" data-key={props.m.id}>
      <div>
        <Icon.info />
        <span>{noticeForPeople(props.m.text, 'you')}</span>
        <time>{clockTime(props.m.ts)}</time>
      </div>
    </li>
  )
}

export function TalkLine(props: { row: Extract<Row, { kind: 'talk' }> }) {
  const ctl = useCtl()
  const agents = useOffice((s) => s.agents)
  const { row } = props
  const names = row.agents.map((id) => agents.get(id)?.name ?? 'someone who left')
  return (
    <li class="event" data-key={row.key} data-loose>
      <button type="button" onClick={() => ctl.openChat({ kind: 'talk' })}>
        <Faces ids={row.agents} max={3} />
        <span>
          {nameList(names, 3)} exchanged {count(row.count, 'message')}
        </span>
        <time>{clockTime(row.ts)}</time>
      </button>
    </li>
  )
}

export function DecisionLine(props: { approval: Approval; at: number; rowKey: string }) {
  const a = props.approval
  const agent = useOffice((s) => s.agents.get(a.agentId))
  const machine = useOffice((s) => s.machines.get(a.deviceId)?.name) ?? 'its computer'
  const card = describeApproval(a, machine)
  const sign = signOf(a)
  return (
    <li class="event" data-key={props.rowKey}>
      <details>
        <summary>
          <span class={`sign ${sign}`}>
            {sign === 'yes' ? <Icon.check /> : sign === 'no' ? <Icon.close /> : <Icon.minus />}
          </span>
          <span>
            <b>{agent?.name ?? 'An agent'}</b> wanted to {card.wants}. {outcomeOf(a)}.
          </span>
          <time>{clockTime(props.at)}</time>
        </summary>
        <ApprovalFields fields={card.fields} />
      </details>
    </li>
  )
}

export function MeetingLine(props: { row: Extract<Row, { kind: 'meeting' }> }) {
  const ctl = useCtl()
  const { row } = props
  const { meeting } = row
  const by = meeting.createdBy
  const host = useOffice((s) => (by.kind === 'agent' ? s.agents.get(by.agentId)?.name : undefined))
  const who = by.kind === 'operator' ? 'You' : (host ?? 'An agent')
  const open = () => ctl.openChat({ kind: 'meeting', id: meeting.meetingId })
  return (
    <li class="event" data-key={row.key}>
      <button type="button" onClick={open}>
        <Icon.meeting />
        <span>
          {row.what === 'started' ? (
            <>
              {who} started the meeting <b>{meeting.topic}</b>
            </>
          ) : (
            <>
              The meeting <b>{meeting.topic}</b> ended
            </>
          )}
        </span>
        <time>{clockTime(row.ts)}</time>
      </button>
      {row.what === 'ended' && meeting.summary ? <Outcome meeting={meeting} /> : null}
    </li>
  )
}

function Outcome(props: { meeting: Meeting }) {
  return (
    <div class="outcome">
      <Markdown text={props.meeting.summary ?? ''} />
    </div>
  )
}
