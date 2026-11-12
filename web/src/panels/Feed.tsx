// Transcript feed (direct messages, meetings, system notices) and the meeting view (topic, members,
// messages, artifacts, say box, end/resume, export). All hub text renders as text nodes.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { AgentInfo, Approval, Meeting, UiMessage } from '../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../app/context'
import { fallbackColor } from '../office/appearance'
import {
  activeAgentMembers,
  isLive,
  liveMeetings,
  meetingArtifacts,
  meetingMessages,
} from '../state/selectors'
import { clockTime, duration, END_REASONS, shortHandle } from './format'
import { IconBack, IconDownload, IconSend, SysIcon } from './icons'

function useColor(): (agentId: string | undefined) => string {
  const ctl = useCtl()
  return (id) => (id ? (ctl.scene.colorOf(id) ?? fallbackColor(id)) : '#cfc3b4')
}

function Avatar(props: { color: string; kind?: 'op' | 'sys'; title?: string }) {
  return (
    <span
      class={`av${props.kind ? ` ${props.kind}` : ''}`}
      style={props.kind ? undefined : { '--c': props.color }}
      title={props.title}
      aria-hidden="true"
    />
  )
}

export function MessageItem(props: {
  m: UiMessage
  agents: ReadonlyMap<string, AgentInfo>
  showRoom?: boolean
}) {
  const ctl = useCtl()
  const colorOf = useColor()
  const { m } = props
  const [open, setOpen] = useState(false)
  if (m.from.kind === 'system') {
    return (
      <li>
        <div class="sys">
          <span class="ico">
            {m.text.toLowerCase().includes('paused') ? <SysIcon.hand /> : <SysIcon.info />}
          </span>
          <span class="txt">
            {m.roomTopic && props.showRoom ? <b>{m.roomTopic}: </b> : null}
            {m.text}
          </span>
          <span class="time">{clockTime(m.ts)}</span>
        </div>
      </li>
    )
  }
  const fromAgent = m.from.kind === 'agent' ? props.agents.get(m.from.agentId) : undefined
  const name = m.from.kind === 'operator' ? 'you' : (fromAgent?.name ?? shortHandle(m.fromLabel))
  const dm = m.to.kind === 'agent'
  const toName =
    m.to.kind === 'agent' ? (props.agents.get(m.to.agentId)?.name ?? shortHandle(m.toLabel)) : m.roomTopic
  const long = m.text.length > 420 || m.text.split('\n').length > 7
  return (
    <li class={`msg${dm ? ' dm' : ''}${m.from.kind === 'operator' ? ' op' : ''}`}>
      {m.from.kind === 'operator' ? (
        <Avatar color="" kind="op" />
      ) : (
        <Avatar color={colorOf(m.from.kind === 'agent' ? m.from.agentId : undefined)} />
      )}
      <div style={{ minWidth: 0 }}>
        <div class="who">
          <span class="name" title={m.fromLabel}>
            {name}
          </span>
          {(dm || props.showRoom) && toName ? <span class="to">→ {toName}</span> : null}
          {m.type === 'ask' ? (
            <span class="tag ask">ask</span>
          ) : m.type === 'answer' ? (
            <span class="tag answer">answer</span>
          ) : fromAgent ? (
            <span class="tag">{fromAgent.vendor}</span>
          ) : null}
          <span class="time">{clockTime(m.ts)}</span>
        </div>
        {m.text ? <div class={`text${long && !open ? ' clamp' : ''}`}>{m.text}</div> : null}
        {long ? (
          <button type="button" class="more" onClick={() => setOpen(!open)}>
            {open ? 'Show less' : 'Show more'}
          </button>
        ) : null}
        {m.artifact ? (
          <button
            type="button"
            class="art"
            onClick={() =>
              m.artifact &&
              ctl.ui.set({ modal: { kind: 'artifact', name: m.artifact.name, version: m.artifact.version } })
            }
          >
            <span class="doc" aria-hidden="true" />
            <span style={{ minWidth: 0 }}>
              <div class="fn">{m.artifact.name}</div>
              <div class="meta">
                {m.artifact.mime} · {(m.artifact.size / 1024).toFixed(1)} KB
              </div>
            </span>
            <span class="v">v{m.artifact.version}</span>
          </button>
        ) : null}
        {m.redactions && m.redactions.count > 0 ? (
          <div class="hint">{m.redactions.count} secret(s) redacted before sending</div>
        ) : null}
      </div>
    </li>
  )
}

function useStickToBottom(dep: unknown) {
  const ref = useRef<HTMLUListElement>(null)
  const stick = useRef(true)
  useLayoutEffect(() => {
    const el = ref.current?.closest('.panel-body')
    if (!el) return
    if (stick.current) el.scrollTop = el.scrollHeight
  }, [dep])
  useEffect(() => {
    const el = ref.current?.closest('.panel-body')
    if (!el) return undefined
    const on = () => {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
    }
    el.addEventListener('scroll', on, { passive: true })
    return () => el.removeEventListener('scroll', on)
  }, [])
  return ref
}

function MeetingCard(props: { m: Meeting }) {
  const ctl = useCtl()
  const colorOf = useColor()
  const now = useNow(ctl)
  const { m } = props
  const ids = activeAgentMembers(m)
  return (
    <button type="button" class="meet-card" onClick={() => ctl.openMeeting(m.meetingId)}>
      <div class="top">
        <span class={`pill ${m.status === 'paused' ? 'paused' : 'live'}`}>
          {m.status === 'paused' ? 'paused' : 'live'}
        </span>
        <span class="title">{m.topic}</span>
        <span class="avs">
          {ids.slice(0, 5).map((id) => (
            <Avatar key={id} color={colorOf(id)} />
          ))}
        </span>
      </div>
      <div class="meta">
        <span>
          {m.turns}/{m.maxTurns} turns
        </span>
        <span>· {duration(now - m.createdAt)}</span>
        <span>· {ids.length} in the room</span>
      </div>
    </button>
  )
}

type Part = string | { b: string } | { code: string }
type Entry =
  | { kind: 'msg'; ts: number; key: string; m: UiMessage }
  | {
      kind: 'event'
      ts: number
      key: string
      icon: 'meet' | 'end' | 'hand' | 'check'
      cls: '' | 'req' | 'ok' | 'bad'
      parts: Part[]
      room: boolean
      meetingId?: string
    }

function buildEntries(
  messages: readonly UiMessage[],
  meetings: ReadonlyMap<string, Meeting>,
  approvals: ReadonlyMap<string, Approval>,
  agents: ReadonlyMap<string, AgentInfo>,
): Entry[] {
  const name = (id: string) => agents.get(id)?.name ?? 'an agent'
  const out: Entry[] = []
  for (const m of messages) {
    // Invitations and other notices addressed to a single agent are for that agent, not the operator.
    if (m.from.kind === 'system' && m.to.kind === 'agent') continue
    out.push({ kind: 'msg', ts: m.ts, key: m.id, m })
  }
  for (const m of meetings.values()) {
    const host =
      m.createdBy.kind === 'agent'
        ? name(m.createdBy.agentId)
        : m.createdBy.kind === 'operator'
          ? 'you'
          : 'officemates'
    const others = m.members
      .filter((x) => x.kind === 'agent' && !(m.createdBy.kind === 'agent' && x.id === m.createdBy.agentId))
      .map((x) => name(x.id))
    out.push({
      kind: 'event',
      ts: m.createdAt,
      key: `ms:${m.meetingId}`,
      icon: 'meet',
      cls: '',
      room: true,
      meetingId: m.meetingId,
      parts: [{ b: host }, ' started ', { b: m.topic }, others.length ? ` with ${others.join(', ')}` : ''],
    })
    if (m.status === 'ended' && m.endedAt)
      out.push({
        kind: 'event',
        ts: m.endedAt,
        key: `me:${m.meetingId}`,
        icon: 'end',
        cls: '',
        room: true,
        meetingId: m.meetingId,
        parts: [{ b: m.topic }, ` ended${m.endReason ? `: ${END_REASONS[m.endReason]}` : ''}`],
      })
  }
  for (const a of approvals.values()) {
    const who = name(a.agentId)
    const cmd = (a.detail || a.summary).split('\n')[0] ?? ''
    out.push({
      kind: 'event',
      ts: a.createdAt,
      key: `ar:${a.approvalId}`,
      icon: 'hand',
      cls: 'req',
      room: false,
      parts: [{ b: who }, ' needs approval ', { code: cmd.length > 80 ? `${cmd.slice(0, 77)}…` : cmd }],
    })
    if (a.status !== 'pending' && a.decidedAt) {
      const verb =
        a.status === 'allowed'
          ? 'Approved'
          : a.status === 'denied'
            ? 'Denied'
            : a.status === 'expired'
              ? 'Expired'
              : 'Withdrawn'
      out.push({
        kind: 'event',
        ts: a.decidedAt,
        key: `ad:${a.approvalId}`,
        icon: 'check',
        cls: a.status === 'allowed' ? 'ok' : 'bad',
        room: false,
        parts: [`${verb}: `, { b: who }, ` ${a.summary}`],
      })
    }
  }
  return out.sort((p, q) => p.ts - q.ts)
}

function EventItem(props: { e: Extract<Entry, { kind: 'event' }> }) {
  const ctl = useCtl()
  const e = props.e
  const Icon = SysIcon[e.icon]
  return (
    <li>
      <div class={`sys ${e.cls}`}>
        <span class="ico">
          <Icon />
        </span>
        <span class="txt">
          {e.parts.map((p, i) =>
            typeof p === 'string' ? (
              p
            ) : 'b' in p ? (
              e.meetingId && i === 2 ? (
                <button
                  key={i}
                  type="button"
                  class="linkish"
                  onClick={() => e.meetingId && ctl.openMeeting(e.meetingId)}
                >
                  {p.b}
                </button>
              ) : (
                <b key={i}>{p.b}</b>
              )
            ) : (
              <code key={i}>{p.code}</code>
            ),
          )}
        </span>
        <span class="time">{clockTime(e.ts)}</span>
      </div>
    </li>
  )
}

export function FeedTab() {
  const meetingsLive = useOffice((s) => liveMeetings(s))
  const messages = useOffice((s) => s.messages)
  const meetings = useOffice((s) => s.meetings)
  const approvals = useOffice((s) => s.approvals)
  const agents = useOffice((s) => s.agents)
  const [filter, setFilter] = useState<'all' | 'meetings' | 'dms'>('all')
  const [limit, setLimit] = useState(150)
  const entries = useMemo(
    () => buildEntries(messages, meetings, approvals, agents),
    [messages, meetings, approvals, agents],
  )
  const shown = entries.filter((e) => {
    if (filter === 'all') return true
    if (e.kind === 'event') return filter === 'meetings' && e.room
    return filter === 'meetings' ? e.m.to.kind === 'room' : e.m.to.kind === 'agent'
  })
  const slice = shown.slice(-limit)
  const ref = useStickToBottom(slice.length && slice[slice.length - 1]?.key)
  const first = useRef(true)
  useEffect(() => {
    first.current = false
  }, [])
  return (
    <>
      {meetingsLive.length > 0 && (
        <>
          <div class="section-h">Live meetings</div>
          <div class="meet-cards">
            {meetingsLive.map((m) => (
              <MeetingCard key={m.meetingId} m={m} />
            ))}
          </div>
        </>
      )}
      <div class="section-h">
        Transcript
        <span class="sp" />
      </div>
      <fieldset class="filters">
        <legend class="sr-only">Filter the transcript</legend>
        {(
          [
            ['all', 'All'],
            ['meetings', 'Meetings'],
            ['dms', 'Direct'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            class="chip-btn"
            aria-pressed={filter === id}
            onClick={() => setFilter(id)}
          >
            {label}
          </button>
        ))}
      </fieldset>
      {shown.length > slice.length && (
        <button type="button" class="btn small ghost" onClick={() => setLimit(limit + 150)}>
          Show earlier messages
        </button>
      )}
      {slice.length === 0 ? (
        <div class="empty">Nothing yet. Messages between agents and meeting talk show up here.</div>
      ) : (
        <ul
          ref={ref}
          class={`feed${first.current ? ' instant' : ''}`}
          aria-live="polite"
          aria-relevant="additions"
        >
          {slice.map((e) =>
            e.kind === 'msg' ? (
              <MessageItem key={e.key} m={e.m} agents={agents} showRoom={filter !== 'dms'} />
            ) : (
              <EventItem key={e.key} e={e} />
            ),
          )}
        </ul>
      )}
    </>
  )
}

export function MeetingView(props: { id: string }) {
  const ctl = useCtl()
  const colorOf = useColor()
  const now = useNow(ctl)
  const meeting = useOffice((s) => s.meetings.get(props.id))
  const messages = useOffice((s) => meetingMessages(s, props.id))
  const artifacts = useOffice((s) => meetingArtifacts(s, props.id))
  const agents = useOffice((s) => s.agents)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const ref = useStickToBottom(messages.length)
  if (!meeting) {
    return (
      <div class="empty">
        This meeting is no longer in the list.{' '}
        <button type="button" class="btn small" onClick={() => ctl.openMeeting(null)}>
          Back
        </button>
      </div>
    )
  }
  const live = isLive(meeting)
  const members = meeting.members.filter((x) => x.kind === 'agent')
  const send = () => {
    if (ctl.say({ kind: 'room', roomId: meeting.meetingId }, text)) setText('')
  }
  const exportMinutes = async () => {
    setBusy(true)
    const r = await ctl.api.exportMeeting(meeting.meetingId)
    setBusy(false)
    if (!r.ok || r.data === null) {
      ctl.toast('error', r.error ?? 'Export failed')
      return
    }
    const blob = new Blob([r.data], { type: 'text/markdown' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `meeting-${meeting.meetingId}.md`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }
  return (
    <div>
      <div class="mhead">
        <button
          type="button"
          class="btn icon small ghost"
          aria-label="Back to the transcript"
          onClick={() => ctl.openMeeting(null)}
        >
          <IconBack />
        </button>
        <div style={{ minWidth: 0, flex: 1 }}>
          <h2>{meeting.topic}</h2>
          <div class="sub">
            <span class={`pill ${meeting.status === 'active' ? 'live' : meeting.status}`}>
              {meeting.status === 'active' ? 'live' : meeting.status}
            </span>
            <span>
              {meeting.turns}/{meeting.maxTurns} turns
            </span>
            <span>
              {live
                ? `${duration(now - meeting.createdAt)} so far`
                : meeting.endedAt
                  ? `${duration(meeting.endedAt - meeting.createdAt)} long`
                  : ''}
            </span>
            {meeting.endReason ? <span>{END_REASONS[meeting.endReason]}</span> : null}
          </div>
        </div>
      </div>
      <div class="members">
        {members.map((x) => {
          const a = agents.get(x.id)
          return (
            <span key={x.id} class={`member${x.leftAt ? ' gone' : ''}`} title={a?.handle ?? x.id}>
              <Avatar color={colorOf(x.id)} />
              {a?.name ?? 'agent'}
            </span>
          )
        })}
        {meeting.members.some((x) => x.kind === 'operator') ? (
          <span class="member">
            <Avatar color="" kind="op" />
            you
          </span>
        ) : null}
      </div>
      {meeting.summary ? (
        <div class="box">
          <h3>Summary</h3>
          {meeting.summary}
        </div>
      ) : meeting.agenda ? (
        <div class="box">
          <h3>Agenda</h3>
          {meeting.agenda}
        </div>
      ) : null}
      <div class="row" style={{ marginBottom: '12px' }}>
        {meeting.status === 'paused' && (
          <button
            type="button"
            class="btn small primary"
            onClick={() => ctl.resumeMeeting(meeting.meetingId)}
          >
            Resume meeting
          </button>
        )}
        {live && (
          <button type="button" class="btn small danger" onClick={() => ctl.endMeeting(meeting.meetingId)}>
            End meeting
          </button>
        )}
        <button type="button" class="btn small" disabled={busy} onClick={exportMinutes}>
          <IconDownload />
          Export minutes
        </button>
      </div>
      {artifacts.length > 0 && (
        <>
          <div class="section-h">Artifacts</div>
          {artifacts.map((a) => (
            <button
              key={`${a.name}@${a.version}`}
              type="button"
              class="art"
              style={{ marginBottom: '8px' }}
              onClick={() => ctl.ui.set({ modal: { kind: 'artifact', name: a.name, version: a.version } })}
            >
              <span class="doc" aria-hidden="true" />
              <span style={{ minWidth: 0 }}>
                <div class="fn">{a.name}</div>
                <div class="meta">{a.note ?? a.mime}</div>
              </span>
              <span class="v">v{a.version}</span>
            </button>
          ))}
        </>
      )}
      <div class="section-h">Conversation</div>
      {messages.length === 0 ? (
        <div class="empty">No messages yet.</div>
      ) : (
        <ul ref={ref} class="feed">
          {messages.map((m) => (
            <MessageItem key={m.id} m={m} agents={agents} />
          ))}
        </ul>
      )}
      {live && (
        <div style={{ marginTop: '14px' }}>
          <div class="say">
            <textarea
              aria-label={`Say something in ${meeting.topic}`}
              placeholder="Say something to the room…"
              value={text}
              maxLength={16384}
              rows={2}
              onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  send()
                }
              }}
            />
            <button
              type="button"
              class="btn primary icon"
              aria-label="Send to the meeting"
              disabled={!text.trim()}
              onClick={send}
            >
              <IconSend />
            </button>
          </div>
          <div class="hint">
            Agents see this as a message from the operator. Enter sends, Shift+Enter adds a line.
          </div>
        </div>
      )}
    </div>
  )
}

export function ArtifactModal(props: { name: string; version: number }) {
  const ctl = useCtl()
  const [state, setState] = useState<
    { content: string; mime: string; note?: string } | { error: string } | null
  >(null)
  useEffect(() => {
    let live = true
    void ctl.api.artifact(props.name, props.version).then((r) => {
      if (!live) return
      if (r.ok && r.data)
        setState({
          content: r.data.content,
          mime: r.data.artifact.mime,
          ...(r.data.artifact.note ? { note: r.data.artifact.note } : {}),
        })
      else setState({ error: r.error ?? 'Could not load the artifact' })
    })
    return () => {
      live = false
    }
  }, [ctl, props.name, props.version])
  return (
    <div class="modal wide" role="dialog" aria-modal="true" aria-label={`${props.name} v${props.version}`}>
      <div class="row" style={{ marginBottom: '10px' }}>
        <h2 class="mono" style={{ margin: 0, wordBreak: 'break-all' }}>
          {props.name} <span class="pill">v{props.version}</span>
        </h2>
        <span class="sp" />
        <button type="button" class="btn small" onClick={() => ctl.ui.set({ modal: null })}>
          Close
        </button>
      </div>
      {state === null ? (
        <p>Loading…</p>
      ) : 'error' in state ? (
        <p>{state.error}</p>
      ) : (
        <>
          {state.note ? <p>{state.note}</p> : null}
          <pre class="content">{state.content}</pre>
        </>
      )}
    </div>
  )
}
