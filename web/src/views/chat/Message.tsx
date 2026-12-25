// One message in a chat. The person's own are bubbles on the right; agents' answers are plain text on the
// left, because they are long and people read them.

import type { ComponentChildren } from 'preact'
import { useContext, useMemo, useState } from 'preact/hooks'
import type { ArtifactRef, UiMessage } from '../../../../src/shared/protocol'
import { useCtl, useOffice } from '../../app/context'
import { nameList } from '../../chat/activity'
import { plainText } from '../../chat/markdown'
import type { Outgoing } from '../../chat/outbox'
import type { Row } from '../../chat/stream'
import { type ChatView, recipientIds } from '../../chat/views'
import { Avatar } from '../../ui/Avatar'
import { useCopy } from '../../ui/Copy'
import { clockTime, fileSize, fullTime } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { useTagName } from './AgentName'
import { Markdown } from './Markdown'
import { StreamScroll } from './scroll'

/** Longer texts are folded, so one report does not push everything else away. */
const FOLD_CHARS = 2400
const FOLD_LINES = 40

function isLong(text: string): boolean {
  if (text.length > FOLD_CHARS) return true
  let lines = 1
  for (const c of text) if (c === '\n' && ++lines > FOLD_LINES) return true
  return false
}

function Body(props: { text: string }) {
  const [open, setOpen] = useState(false)
  const scroll = useContext(StreamScroll)
  const long = useMemo(() => isLong(props.text), [props.text])
  if (!long) return <Markdown text={props.text} />
  return (
    <div class={open ? '' : 'folded'}>
      <Markdown text={props.text} />
      <button
        type="button"
        class="btn small unfold"
        aria-expanded={open}
        onClick={() => {
          scroll.hold()
          setOpen(!open)
        }}
      >
        {open ? 'Show less' : 'Show all'}
      </button>
    </div>
  )
}

export function FileChip(props: { file: ArtifactRef }) {
  const ctl = useCtl()
  const { name, version, size } = props.file
  return (
    <button type="button" class="file-chip" onClick={() => ctl.open({ kind: 'file', name, version })}>
      <Icon.file />
      <span class="name">{name}</span>
      <span class="meta">
        version {version}, {fileSize(size)}
      </span>
    </button>
  )
}

/** The name of whoever wrote it now, or what it was called when it is gone. */
function useSender(m: UiMessage): { id: string | null; name: string; machine: string } {
  const id = m.from.kind === 'agent' ? m.from.agentId : null
  const agent = useOffice((s) => (id ? s.agents.get(id) : undefined))
  const machine = useOffice((s) => (agent ? s.machines.get(agent.deviceId)?.name : undefined))
  const [name = '', from = ''] = m.fromLabel.split('@')
  return { id, name: agent?.name ?? name, machine: machine ?? from }
}

export function Quote(props: { m: UiMessage; onOpen?: () => void }) {
  const { m } = props
  const sender = useSender(m)
  const who = m.from.kind === 'operator' ? 'You' : sender.name
  const text = useMemo(() => plainText(m.text).slice(0, 200), [m.text])
  const inner = (
    <>
      <b>{who}</b> <bdi>{text}</bdi>
    </>
  )
  if (!props.onOpen) return <span class="quote">{inner}</span>
  return (
    <button type="button" class="quote" title="Go to this message" onClick={props.onOpen}>
      {inner}
    </button>
  )
}

function Actions(props: { m: UiMessage; onReply?: (() => void) | undefined }) {
  const { state, copy } = useCopy()
  return (
    <span class="msg-actions">
      {props.onReply ? (
        <button
          type="button"
          class="btn icon small quiet"
          title="Reply"
          aria-label="Reply"
          onClick={props.onReply}
        >
          <Icon.reply />
        </button>
      ) : null}
      <button
        type="button"
        class="btn icon small quiet"
        title={state === 'copied' ? 'Copied' : 'Copy the text'}
        aria-label="Copy the text"
        onClick={() => copy(props.m.text)}
      >
        {state === 'copied' ? <Icon.check /> : <Icon.copy />}
      </button>
    </span>
  )
}

type MessageRow = Extract<Row, { kind: 'message' }>

export function FromAgent(props: { row: MessageRow; view: ChatView; answered: boolean }) {
  const { m, head, quote } = props.row
  const ctl = useCtl()
  const scroll = useContext(StreamScroll)
  const sender = useSender(m)
  const tagOf = useTagName()
  const known = useOffice((s) => m.to.kind === 'agent' && s.agents.has(m.to.agentId))
  const to = m.to.kind === 'agent' && known ? tagOf(m.to.agentId) : m.toLabel.split('@')[0]
  const asks = m.type === 'ask' && props.view.kind !== 'talk' && props.view.kind !== 'meeting'
  const canReply = sender.id !== null && (props.view.kind === 'team' || props.view.kind === 'agent')
  const reply = () => {
    if (!sender.id) return
    ctl.write(props.view, { replyTo: m.id, ...(props.view.kind === 'team' ? { keep: [sender.id] } : {}) })
  }
  return (
    <li
      id={m.id}
      data-key={m.id}
      class={`msg${head ? ' head' : ''}${asks && !props.answered ? ' asks' : ''}`}
    >
      {head ? (
        <>
          <span class="face">
            <Avatar agentId={sender.id ?? ''} />
          </span>
          <div class="by">
            {sender.id ? (
              <button
                type="button"
                class="name"
                onClick={() => ctl.openChat({ kind: 'agent', id: sender.id as string })}
              >
                {sender.name}
              </button>
            ) : (
              <span class="name">{sender.name}</span>
            )}
            {props.view.kind === 'talk' ? <span class="to">to {to}</span> : null}
            <span class="where">{sender.machine}</span>
            <time title={fullTime(m.ts)}>{clockTime(m.ts)}</time>
          </div>
        </>
      ) : (
        <time class="beside" title={fullTime(m.ts)}>
          {clockTime(m.ts)}
        </time>
      )}
      <div class="text">
        {quote ? <Quote m={quote} onOpen={() => scroll.show(quote.id)} /> : null}
        <Body text={m.text} />
        {m.artifact ? <FileChip file={m.artifact} /> : null}
        {m.redactions && m.redactions.count > 0 ? (
          <p class="note">Something that looked like a secret was taken out of this message.</p>
        ) : null}
        {asks && !props.answered ? (
          <button type="button" class="btn small" onClick={reply}>
            <Icon.reply />
            Answer
          </button>
        ) : null}
      </div>
      <Actions m={m} onReply={canReply ? reply : undefined} />
    </li>
  )
}

/** Whether it arrived: one tick on every computer, two ticks once every agent has read it. */
function Receipt(props: { m: UiMessage }) {
  const { m } = props
  const tagOf = useTagName()
  const list = m.recipients
  if (!list || list.length === 0) return null
  const names = (state: (typeof list)[number]['state']) =>
    list.filter((r) => r.state === state).map((r) => tagOf(r.agentId))
  const read = names('acked')
  const there = names('delivered')
  const waiting = names('queued')
  const all = read.length === list.length
  const parts = [
    read.length > 0 ? `Read by ${nameList(read, 8)}.` : '',
    there.length > 0 ? `Received by ${nameList(there, 8)}.` : '',
    waiting.length > 0 ? `Not received by ${nameList(waiting, 8)} yet.` : '',
  ].filter(Boolean)
  return (
    <span class={`receipt${all ? ' read' : waiting.length > 0 ? ' open' : ''}`} title={parts.join(' ')}>
      {all ? <Icon.checks /> : waiting.length > 0 ? <Icon.clock /> : <Icon.check />}
      <span class="sr-only">{parts.join(' ')}</span>
    </span>
  )
}

function useAudienceLabel(ids: readonly string[], view: ChatView): string | null {
  const tagOf = useTagName()
  if (view.kind === 'meeting') return null
  const others = view.kind === 'agent' ? ids.filter((id) => id !== view.id) : ids
  if (others.length === 0) return null
  const list = others.length > 3 ? `${others.length} agents` : nameList(others.map(tagOf))
  return view.kind === 'agent' ? `also to ${list}` : `to ${list}`
}

function Bubble(props: { text: string; children: ComponentChildren }) {
  return (
    <div class="bubble">
      {props.children}
      <Body text={props.text} />
    </div>
  )
}

export function FromPerson(props: { row: MessageRow; view: ChatView }) {
  const { m, head, quote } = props.row
  const scroll = useContext(StreamScroll)
  const to = useAudienceLabel(recipientIds(m), props.view)
  const when = (
    <>
      <time title={fullTime(m.ts)}>{clockTime(m.ts)}</time>
      <Receipt m={m} />
    </>
  )
  return (
    <li id={m.id} data-key={m.id} class={`msg mine${head ? ' head' : ''}`}>
      {head ? (
        <div class="by">
          {to ? <span class="to">{to}</span> : null}
          {when}
        </div>
      ) : null}
      <div class="line">
        <Actions m={m} />
        {head ? null : <span class="beside">{when}</span>}
        <Bubble text={m.text}>
          {quote ? <Quote m={quote} onOpen={() => scroll.show(quote.id)} /> : null}
        </Bubble>
      </div>
    </li>
  )
}

/** A message the hub has not confirmed. If it fails, nothing that was typed is lost. */
export function Unsent(props: { item: Outgoing; view: ChatView }) {
  const { item } = props
  const ctl = useCtl()
  const to = useAudienceLabel(item.recipients, props.view)
  const failed = item.state === 'failed'
  const edit = () => {
    ctl.outbox.remove(item.id)
    ctl.write(item.view, {
      text: item.text,
      replyTo: item.replyTo ?? null,
      keep: item.everyone ? [] : item.recipients,
    })
  }
  return (
    <li class={`msg mine head${failed ? ' failed' : ' sending'}`} data-key={item.id}>
      <div class="by">
        {to ? <span class="to">{to}</span> : null}
        {failed ? null : <span>Sending…</span>}
      </div>
      <div class="line">
        <Bubble text={item.text}>{null}</Bubble>
      </div>
      {failed ? (
        <div class="failure" role="alert">
          <span>
            <Icon.alert />
            {item.unknown ? `${item.error} It may have arrived.` : `Not sent. ${item.error ?? ''}`}
          </span>
          <button type="button" class="btn small" onClick={() => void ctl.outbox.retry(item.id)}>
            Send again
          </button>
          <button type="button" class="btn small quiet" onClick={edit}>
            Edit
          </button>
          <button type="button" class="btn small quiet" onClick={() => ctl.outbox.remove(item.id)}>
            Delete
          </button>
        </div>
      ) : null}
    </li>
  )
}
