// Where the person writes. Tags decide who gets the message, and the line above the box always says who
// that is before anything is sent.

import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks'
import { useCtl, useOffice } from '../../app/context'
import type { DraftText } from '../../app/drafts'
import { useSelect } from '../../app/observable'
import { obstacle, retag, untag } from '../../chat/compose'
import {
  audienceOf,
  completeTag,
  isWhole,
  openTag,
  type Suggestion,
  suggest,
  tagName,
} from '../../chat/mentions'
import type { ChatView } from '../../chat/views'
import { sortedAgents } from '../../state/selectors'
import { Icon } from '../../ui/icons'
import { useTagName } from './AgentName'
import { markTags } from './Markdown'
import { Quote } from './Message'
import { ObstacleLine } from './Obstacle'
import { Recipients } from './Recipients'
import { optionId, TagMenu, tagOf } from './TagMenu'

/** Longer than this, a hint in the box would be cut off on a phone and beside a wide office. */
const HINT_MAX = 26

export function hintFor(names: readonly string[]): string {
  const all = `Message ${names.join(' and ')}`
  if (all.length <= HINT_MAX) return all
  return names.length === 1 ? 'Message this agent' : `Message these ${names.length} agents`
}

/** On a touch keyboard Enter starts a new line; there is a button to send. */
const touch = (): boolean => matchMedia('(pointer: coarse)').matches

export function Composer(props: {
  view: ChatView
  /** What the box is for. */
  label: string
  /** The hint in the empty box, when it is not the label. */
  hint?: string
}) {
  const { view } = props
  const ctl = useCtl()
  const menuId = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const byId = useOffice((s) => s.agents)
  const agents = useOffice(sortedAgents)
  const draft = useSelect(ctl.drafts, () => ctl.drafts.of(view))
  const focus = useSelect(ctl.drafts, (d) => d.focus)
  const [caret, setCaret] = useState(0)
  const [active, setActive] = useState(0)
  /** Where the tag starts whose list was closed with Escape. */
  const [closed, setClosed] = useState<number | null>(null)
  /** The text the person was asked about and sends anyway. */
  const [insist, setInsist] = useState<string | null>(null)

  const replyTo = useOffice((s) =>
    draft.replyTo ? s.messages.find((m) => m.id === draft.replyTo) : undefined,
  )
  const audience = useMemo(() => {
    if (view.kind === 'meeting') return null
    const scope =
      view.kind === 'agent'
        ? ({ kind: 'agent', agentId: view.id } as const)
        : ({ kind: 'team', keep: draft.keep } as const)
    return audienceOf(draft.text, scope, agents)
  }, [draft, agents, view])
  const kept = view.kind === 'team' && audience && !audience.everyone ? audience.ids : []
  const names = kept.map(useTagName())
  const text = draft.text.trim()
  const problem = text ? obstacle(text, audience, agents) : null
  /** A name nobody has is mentioned only on sending: before that, somebody is still typing it. */
  const told = problem?.kind === 'unknown' && insist !== text ? null : problem

  const tag = view.kind === 'meeting' ? null : openTag(draft.text, caret)
  const suggestions = tag && tag.start !== closed ? suggest(tag.query, agents) : []
  const menu = suggestions.length > 0
  const at = Math.min(active, suggestions.length - 1)

  const update = (patch: Partial<DraftText>) => ctl.drafts.update(view, patch)
  const put = (text: string, to: number) => {
    update({ text })
    setCaret(to)
    const el = input.current
    if (!el) return
    el.value = text
    el.focus()
    el.setSelectionRange(to, to)
  }
  const moved = (e: { currentTarget: HTMLTextAreaElement }) => {
    const to = e.currentTarget.selectionStart
    if (to === caret) return
    setCaret(to)
    setActive(0)
  }

  useEffect(() => {
    const el = input.current
    if (!el || (focus === 0 && touch())) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    setCaret(el.value.length)
  }, [focus])

  const pick = (s: Suggestion) => {
    if (!tag) return
    const next = completeTag(draft.text, caret, tag, tagOf(s))
    put(next.text, next.caret)
    setActive(0)
  }
  const send = () => {
    if (!text) return
    if (problem && !(problem.kind === 'unknown' && insist === text)) {
      setInsist(text)
      return
    }
    void ctl.outbox.send({
      view,
      text,
      recipients: audience?.ids ?? [],
      everyone: audience?.everyone ?? false,
      ...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
    })
    // Who it went to stays selected, so an answer to an answer needs no tag.
    const keep = view.kind === 'team' && audience && !audience.everyone ? audience.ids : []
    update({ text: '', replyTo: null, keep })
    setInsist(null)
    setCaret(0)
  }
  const remove = (ids: readonly string[]) => {
    const rest = ids.reduce((t, id) => untag(t, id, agents), draft.text)
    update({ text: rest, keep: draft.keep.filter((id) => !ids.includes(id)), replyTo: null })
    input.current?.focus()
  }
  const startTag = () => {
    const before = draft.text.slice(0, caret)
    const gap = /(^|\s)$/.test(before) ? '' : ' '
    setClosed(null)
    put(`${before}${gap}@${draft.text.slice(caret)}`, caret + gap.length + 1)
  }
  const onKeyDown = (e: KeyboardEvent) => {
    // While an input method builds a character, its keys are its own.
    if (e.isComposing || e.keyCode === 229) return
    if (menu) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setActive((at + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length)
        return
      }
      // A name that is already there in full needs no completing: Enter sends, as it does everywhere else.
      const sends = e.key === 'Enter' && active === 0 && tag !== null && isWhole(tag.query, agents)
      if ((e.key === 'Enter' && !e.shiftKey && !sends) || e.key === 'Tab') {
        e.preventDefault()
        pick(suggestions[at] as Suggestion)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setClosed(tag?.start ?? null)
        return
      }
    }
    if (e.key === 'Escape' && draft.replyTo) update({ replyTo: null })
    if (e.key === 'Enter' && !e.shiftKey && !touch()) {
      e.preventDefault()
      send()
    }
    if (e.key === 'Backspace' && draft.text === '' && draft.keep.length > 0)
      update({ keep: draft.keep.slice(0, -1) })
  }

  const chosen = menu ? (suggestions[at] as Suggestion) : null
  return (
    <form
      class="composer"
      onSubmit={(e) => {
        e.preventDefault()
        send()
      }}
    >
      {menu ? (
        <TagMenu id={menuId} suggestions={suggestions} active={at} onActive={setActive} onPick={pick} />
      ) : null}
      {told ? (
        <ObstacleLine
          problem={told}
          agents={byId}
          onUse={(id) => {
            const agent = byId.get(id)
            if (!agent || !('name' in told)) return
            const fixed = retag(draft.text, told.name, tagName(agent, agents), agents)
            put(fixed, fixed.length)
          }}
        />
      ) : null}
      <div class="write">
        {audience ? <Recipients view={view} audience={audience} agents={byId} onRemove={remove} /> : null}
        {replyTo ? (
          <div class="replying">
            <Icon.reply />
            <Quote m={replyTo} />
            <button
              type="button"
              class="btn icon small quiet"
              aria-label="Do not answer this message"
              onClick={() => update({ replyTo: null })}
            >
              <Icon.close />
            </button>
          </div>
        ) : null}
        <div class="box">
          <div class="grow">
            <div class="behind" dir="auto" aria-hidden="true">
              {markTags(draft.text, agents)}{' '}
            </div>
            <textarea
              ref={input}
              rows={1}
              dir="auto"
              value={draft.text}
              placeholder={names.length > 0 ? hintFor(names) : (props.hint ?? props.label)}
              aria-label={props.label}
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-controls={menu ? menuId : undefined}
              aria-activedescendant={menu ? optionId(menuId, at) : undefined}
              onInput={(e) => {
                update({ text: e.currentTarget.value })
                setCaret(e.currentTarget.selectionStart)
                setActive(0)
                if (tag?.start !== closed) setClosed(null)
              }}
              onKeyDown={onKeyDown}
              onKeyUp={moved}
              onClick={moved}
            />
          </div>
          <div class="tools">
            {audience ? (
              <button
                type="button"
                class="btn icon quiet"
                title="Tag an agent"
                aria-label="Tag an agent"
                onMouseDown={(e) => e.preventDefault()}
                onClick={startTag}
              >
                <Icon.at />
              </button>
            ) : null}
            <button
              type="submit"
              class="btn icon primary"
              title="Send"
              aria-label="Send"
              disabled={text === ''}
            >
              <Icon.send />
            </button>
          </div>
        </div>
      </div>
      <span class="sr-only" aria-live="polite">
        {chosen ? `${tagOf(chosen)}, ${at + 1} of ${suggestions.length}` : ''}
      </span>
    </form>
  )
}
