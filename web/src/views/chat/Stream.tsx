// The messages of one chat. Long chats are drawn from the end, in steps, and older messages come from the
// hub when somebody scrolls up to them.

import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { UiMessage } from '../../../../src/shared/protocol'
import { useCtl, useOffice } from '../../app/context'
import { useSelect } from '../../app/observable'
import { plainText } from '../../chat/markdown'
import { buildStream, openQuestions, type Row } from '../../chat/stream'
import { belongsTo, type ChatView, chatKey, isTeamMessage } from '../../chat/views'
import { hasMore } from '../../state/selectors'
import { firstUnread } from '../../state/unread'
import { count, dayName } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { DecisionLine, MeetingLine, NoticeLine, TalkLine } from './Event'
import { FromAgent, FromPerson, Unsent } from './Message'
import { Scroller, type StreamControl, StreamScroll } from './scroll'

/** Rows drawn at first, and added per step. */
const ROWS = 100
const NONE: readonly UiMessage[] = []

function RowView(props: { row: Row; view: ChatView; open: boolean }) {
  const { row, view, open } = props
  const ctl = useCtl()
  // The same element again means nothing below it is looked at: most rows never change.
  const parts = row.kind === 'message' ? [row.m, row.head, row.quote] : [row, null, null]
  return useMemo(() => {
    switch (row.kind) {
      case 'day':
        return (
          <li class="day" data-key={row.key} data-loose>
            <span>{dayName(row.ts, ctl.now())}</span>
          </li>
        )
      case 'new':
        return (
          <li class="new" data-key={row.key} data-loose>
            <span>New</span>
          </li>
        )
      case 'notice':
        return <NoticeLine m={row.m} />
      case 'talk':
        return <TalkLine row={row} />
      case 'approval':
        return <DecisionLine approval={row.approval} at={row.ts} rowKey={row.key} />
      case 'meeting':
        return <MeetingLine row={row} />
      case 'message':
        return row.m.from.kind === 'operator' ? (
          <FromPerson row={row} view={view} />
        ) : (
          <FromAgent row={row} view={view} answered={!open} />
        )
    }
  }, [...parts, open, ctl])
}

/** Tells screen readers what an agent just wrote. */
function Announcer(props: { last: UiMessage | undefined }) {
  const { last } = props
  const seen = useRef(last?.id)
  const [text, setText] = useState('')
  useEffect(() => {
    if (!last || last.id === seen.current) return
    seen.current = last.id
    if (last.from.kind === 'agent')
      setText(`${last.fromLabel.split('@')[0]}: ${plainText(last.text).slice(0, 300)}`)
  }, [last])
  return (
    <div class="sr-only" aria-live="polite">
      {text}
    </div>
  )
}

/** How far back the chat goes. */
function Top(props: { view: ChatView; hidden: boolean; onRetry(): void }) {
  const ctl = useCtl()
  const key = chatKey(props.view)
  const state = useSelect(ctl.loading, (l) =>
    l.chat === key ? 'loading' : l.failed === key ? 'failed' : null,
  )
  const more = useOffice((s) => hasMore(s, props.view))
  if (state === 'failed')
    return (
      <p class="top">
        Older messages could not be loaded.{' '}
        <button type="button" class="btn small" onClick={props.onRetry}>
          Try again
        </button>
      </p>
    )
  return (
    <p class="top">{more || props.hidden ? (state === 'loading' ? 'Loading older messages…' : ' ') : null}</p>
  )
}

export function Stream(props: { view: ChatView; empty: ComponentChildren; children?: ComponentChildren }) {
  const { view } = props
  const key = chatKey(view)
  const ctl = useCtl()
  const { messages, approvals, meetings, agents } = useOffice((s) => ({
    messages: s.messages,
    approvals: s.approvals,
    meetings: s.meetings,
    agents: s.agents,
  }))
  const older = useOffice((s) => s.older.get(key)?.messages ?? NONE)
  const more = useOffice((s) => hasMore(s, view))
  const outgoing = useSelect(ctl.outbox, (o) => o.items.filter((i) => chatKey(i.view) === key))
  const [newFrom, setNewFrom] = useState(() => firstUnread(messages, ctl.reads.get().marks, view))
  const [limit, setLimit] = useState(ROWS)
  const [atEnd, setAtEnd] = useState(true)
  const box = useRef<HTMLElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const goTo = useRef<string | null>(null)

  const rows = useMemo(
    () =>
      buildStream({
        view,
        older,
        live: messages,
        approvals: approvals.values(),
        meetings: meetings.values(),
        firstUnread: newFrom,
        complete: !more,
      }),
    [key, older, messages, approvals, meetings, newFrom, more],
  )
  const questions = useMemo(
    () => new Set(openQuestions(messages.filter(isTeamMessage), agents, ctl.now()).map((m) => m.id)),
    [messages, agents],
  )
  const shown = rows.slice(-limit)
  const hidden = shown.length < rows.length

  const latest = useRef({ rows, limit, more, messages })
  latest.current = { rows, limit, more, messages }

  const read = () => {
    if (scroller.atEnd && document.visibilityState === 'visible' && document.hasFocus())
      ctl.reads.read(view, latest.current.messages)
  }
  const grow = () => {
    const now = latest.current
    if (now.limit < now.rows.length) setLimit(Math.min(now.rows.length, now.limit + ROWS))
    else if (now.more && ctl.loading.get().failed !== key) void ctl.loadOlder(view)
  }
  const scroller = useMemo(
    () =>
      new Scroller(() => {
        setAtEnd(scroller.atEnd)
        if (scroller.nearTop) grow()
        read()
      }),
    [],
  )
  // The rows on screen are still the old ones here, so this is the moment to note what is visible.
  scroller.remember()
  useLayoutEffect(() => {
    if (!box.current || !list.current) return undefined
    const off = scroller.attach(box.current, list.current)
    scroller.toEnd()
    if (newFrom) scroller.show('new', 'top')
    return off
  }, [])
  useLayoutEffect(() => {
    if (goTo.current) {
      scroller.show(goTo.current, 'middle')
      goTo.current = null
    } else scroller.settle()
  }, [rows, limit, outgoing])
  // Whoever writes something wants to see it, and has seen what was new.
  useLayoutEffect(() => {
    if (outgoing.length === 0) return
    setNewFrom(undefined)
    scroller.toEnd()
  }, [outgoing.length])
  useEffect(() => {
    const back = () => {
      const first = firstUnread(latest.current.messages, ctl.reads.get().marks, view)
      if (first) setNewFrom(first)
      read()
    }
    addEventListener('focus', back)
    return () => removeEventListener('focus', back)
  }, [])
  // Pages of history are not kept once the chat is closed.
  useEffect(() => () => ctl.store.dropOlder(view), [])

  const control = useMemo<StreamControl>(
    () => ({
      hold: () => scroller.hold(),
      show(id) {
        const now = latest.current
        const at = now.rows.findIndex((r) => r.key === id)
        if (at < 0) return
        const needed = now.rows.length - at + 20
        if (needed <= now.limit) return scroller.show(id, 'middle')
        goTo.current = id
        setLimit(needed)
      },
    }),
    [],
  )
  const last = messages.findLast((m) => m.id === rows[rows.length - 1]?.key)
  const isEmpty = rows.length === 0 && outgoing.length === 0
  return (
    <StreamScroll.Provider value={control}>
      <div class="stream-area">
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls has to be reachable with the keyboard */}
        <section class="stream" ref={box} tabIndex={0} aria-label="Messages">
          <div class="column">
            {isEmpty && !more ? (
              props.empty
            ) : (
              <Top
                view={view}
                hidden={hidden}
                onRetry={() => {
                  ctl.loading.set({ failed: null })
                  void ctl.loadOlder(view)
                }}
              />
            )}
            <ol ref={list} class="rows">
              {shown.map((row) => (
                <RowView key={row.key} row={row} view={view} open={questions.has(row.key)} />
              ))}
              {outgoing.map((item) => (
                <Unsent key={item.id} item={item} view={view} />
              ))}
            </ol>
            {props.children}
          </div>
        </section>
        {atEnd ? null : <ToEnd view={view} onClick={() => scroller.toEnd()} />}
        <Announcer last={last} />
      </div>
    </StreamScroll.Provider>
  )
}

function ToEnd(props: { view: ChatView; onClick(): void }) {
  const ctl = useCtl()
  const marks = useSelect(ctl.reads, (r) => r.marks)
  const fresh = useOffice((s) => {
    const first = firstUnread(s.messages, marks, props.view)
    if (!first) return 0
    const from = s.messages.findIndex((m) => m.id === first)
    return s.messages.slice(from).filter((m) => m.from.kind === 'agent' && belongsTo(m, props.view)).length
  })
  return (
    <button type="button" class="btn to-end" onClick={props.onClick}>
      <Icon.down />
      {fresh > 0 ? count(fresh, 'new message') : 'Latest'}
    </button>
  )
}
