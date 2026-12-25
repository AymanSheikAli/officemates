// A meeting: what was said, who is in it, and how much longer it can go on.

import { useState } from 'preact/hooks'
import type { Meeting } from '../../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../../app/context'
import type { ChatView } from '../../chat/views'
import { activeAgentMembers, meetingArtifacts } from '../../state/selectors'
import { Avatar } from '../../ui/Avatar'
import { clockTime, count, fileSize, remaining, span } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { PageHeader } from '../shell/PageHeader'
import { EmptyChat } from './ChatPage'
import { Composer } from './Composer'
import { Markdown } from './Markdown'
import { Stream } from './Stream'

const END_REASONS: Record<NonNullable<Meeting['endReason']>, string> = {
  ended: 'It was finished',
  'max-turns': 'It used up its turns',
  'max-duration': 'It ran out of time',
  idle: 'Nobody said anything any more',
  loop: 'The agents were going in circles',
  operator: 'You ended it',
}

function stateLine(m: Meeting, now: number): string {
  if (m.status === 'ended') {
    const lasted = span((m.endedAt ?? m.createdAt) - m.createdAt)
    const how = m.endReason
      ? `${END_REASONS[m.endReason]} at ${clockTime(m.endedAt ?? m.createdAt)}`
      : 'It is over'
    return lasted === 'now' ? how : `${how}, after ${lasted}`
  }
  const turns = `${m.turns} of ${m.maxTurns} turns`
  if (m.status === 'paused') return `Paused, ${turns}`
  return `${turns}, ${remaining(m.deadline - now)} left`
}

async function download(ctl: ReturnType<typeof useCtl>, m: Meeting): Promise<void> {
  const r = await ctl.api.exportMeeting(m.meetingId)
  if (!r.ok || r.data === null) return ctl.toast('error', r.error ?? 'The transcript could not be loaded.')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([r.data], { type: 'text/markdown' }))
  a.download = `${
    m.topic
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'meeting'
  }.md`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

function About(props: { meeting: Meeting }) {
  const ctl = useCtl()
  const { meeting } = props
  const agents = useOffice((s) => s.agents)
  const files = useOffice((s) => meetingArtifacts(s, meeting.meetingId))
  const here = new Set(activeAgentMembers(meeting))
  const members = [...new Set(meeting.members.filter((m) => m.kind === 'agent').map((m) => m.id))]
  return (
    <div class="about-meeting">
      {meeting.agenda ? (
        <section>
          <h2>Agenda</h2>
          <Markdown text={meeting.agenda} />
        </section>
      ) : null}
      <section>
        <h2>Who is in it</h2>
        <ul class="people">
          {members.map((id) => (
            <li key={id} class={here.has(id) || meeting.status === 'ended' ? '' : 'left'}>
              <button type="button" onClick={() => ctl.openChat({ kind: 'agent', id })}>
                <Avatar agentId={id} size="s" />
                {agents.get(id)?.name ?? 'an agent that is gone'}
                {here.has(id) || meeting.status === 'ended' ? null : <span class="hint">left</span>}
              </button>
            </li>
          ))}
        </ul>
      </section>
      {files.length > 0 ? (
        <section>
          <h2>Files</h2>
          <ul class="files">
            {files.map((f) => (
              <li key={`${f.name}@${f.version}`}>
                <button
                  type="button"
                  class="file-chip"
                  onClick={() => ctl.open({ kind: 'file', name: f.name, version: f.version })}
                >
                  <Icon.file />
                  <span class="name">{f.name}</span>
                  <span class="meta">
                    version {f.version}, {fileSize(f.size)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <button type="button" class="btn small" onClick={() => void download(ctl, meeting)}>
        <Icon.download />
        Download the transcript
      </button>
    </div>
  )
}

export function MeetingChat(props: { id: string }) {
  const ctl = useCtl()
  const now = useNow()
  const [about, setAbout] = useState(false)
  const meeting = useOffice((s) => s.meetings.get(props.id))
  const view: ChatView = { kind: 'meeting', id: props.id }
  if (!meeting)
    return (
      <section class="chat" aria-label="Meeting">
        <PageHeader title="Meeting" />
        <Stream
          view={view}
          empty={<EmptyChat icon={<Icon.meeting />} title="This meeting is not here any more" />}
        />
      </section>
    )
  const over = meeting.status === 'ended'
  const members = count(
    over ? new Set(meeting.members.map((m) => m.id)).size : activeAgentMembers(meeting).length,
    'agent',
  )
  return (
    <section class="chat" aria-label={`Meeting: ${meeting.topic}`}>
      <PageHeader title={meeting.topic} sub={`${members} · ${stateLine(meeting, now)}`}>
        <button type="button" class="btn quiet" aria-expanded={about} onClick={() => setAbout(!about)}>
          <Icon.info />
          <span class="wide-only">Details</span>
        </button>
        {meeting.status === 'paused' ? (
          <button type="button" class="btn go" onClick={() => ctl.resumeMeeting(meeting.meetingId)}>
            Resume
          </button>
        ) : null}
        {over ? null : (
          <button type="button" class="btn" onClick={() => ctl.endMeeting(meeting.meetingId)}>
            End
          </button>
        )}
      </PageHeader>
      {about ? <About meeting={meeting} /> : null}
      <Stream view={view} empty={<EmptyChat icon={<Icon.meeting />} title="Nobody has said anything yet" />}>
        {over && meeting.summary ? (
          <section class="result">
            <h2>What came out of it</h2>
            <Markdown text={meeting.summary} />
          </section>
        ) : null}
      </Stream>
      {over ? (
        <p class="read-only">This meeting is over.</p>
      ) : (
        <Composer view={view} label="Message the meeting" />
      )}
    </section>
  )
}
