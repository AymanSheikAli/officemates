// The card for one decision. It says who asks, on which computer, why, and shows exactly what would run.

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { reveal } from '../../../../src/shared/hidden'
import { OPERATOR_LABEL } from '../../../../src/shared/operator-name'
import type { Approval } from '../../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../../app/context'
import { describeApproval, type Field } from '../../chat/approval'
import { Avatar } from '../../ui/Avatar'
import { CopyBox } from '../../ui/Copy'
import { remaining } from '../../ui/format'
import { Icon } from '../../ui/icons'

/**
 * The buttons work only after this long. When one card makes room for the next, a second click on the same
 * spot must not decide something nobody has read.
 */
const ARM_MS = 700
/** Without an answer from the hub by then, the buttons come back. */
const RETRY_MS = 6000

function useArmed(): boolean {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    const id = setTimeout(() => setArmed(true), ARM_MS)
    return () => clearTimeout(id)
  }, [])
  return armed
}

/** This close to its end a text counts as read to the end, px. */
const END = 8

/**
 * Text with every invisible character spelled out, and its lines numbered when there are several. `onRead`
 * is called once all of it was on screen: at once when it fits, otherwise when it is scrolled to its end.
 */
export function ExactText(props: { text: string; onRead?: (() => void) | undefined }) {
  const box = useRef<HTMLPreElement>(null)
  const read = useRef(props.onRead)
  read.current = props.onRead
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return undefined
    const check = () => {
      const more = el.scrollHeight - el.scrollTop - el.clientHeight >= END
      el.classList.toggle('more', more)
      if (el.clientHeight > 0 && !more) read.current?.()
    }
    const sizes = new ResizeObserver(check)
    sizes.observe(el)
    el.addEventListener('scroll', check, { passive: true })
    check()
    return () => {
      sizes.disconnect()
      el.removeEventListener('scroll', check)
    }
  }, [props.text])
  const lines = props.text.split('\n')
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls has to be reachable with the keyboard
    <pre ref={box} class={`exact${lines.length > 1 ? ' numbered' : ''}`} tabIndex={0}>
      {lines.map((line) => (
        <span class="line">
          {reveal(line).map((p) =>
            'text' in p ? p.text : <mark title="A character you would not see">{p.hidden}</mark>,
          )}
          {'\n'}
        </span>
      ))}
    </pre>
  )
}

const long = (f: Field) => f.value.length > 60 || f.value.includes('\n')

export function ApprovalFields(props: { fields: readonly Field[]; onRead?: (index: number) => void }) {
  if (props.fields.length === 0) return null
  return (
    <div class="fields">
      {props.fields.map((f, i) => (
        <div key={f.name} class={i === 0 || long(f) ? 'field block' : 'field'}>
          {props.fields.length > 1 ? <span class="name">{f.name.replaceAll('_', ' ')}</span> : null}
          <ExactText text={f.value} onRead={props.onRead && (() => props.onRead?.(i))} />
          {f.missing ? (
            <p class="missing">
              <Icon.alert />
              {f.missing}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export function ApprovalCard(props: { approval: Approval }) {
  const a = props.approval
  const ctl = useCtl()
  const now = useNow()
  const agent = useOffice((s) => s.agents.get(a.agentId))
  const machine = useOffice((s) => s.machines.get(a.deviceId)?.name) ?? 'its computer'
  const armed = useArmed()
  const [sent, setSent] = useState<'allow' | 'deny' | null>(null)
  useEffect(() => {
    if (!sent) return undefined
    const id = setTimeout(() => setSent(null), RETRY_MS)
    return () => clearTimeout(id)
  }, [sent])
  const card = describeApproval(a, machine)
  // A long text can push the part that matters out of sight, so allowing it waits until all of it was seen.
  const [unread, setUnread] = useState<readonly number[]>(() => card.fields.map((_, i) => i))
  const hintId = useId()
  const cut = unread.length > 0
  const here = a.kind === 'blocking'
  const decide = (e: MouseEvent, decision: 'allow' | 'deny') => {
    // `detail` counts the clicks: the second one of a double click is never a decision.
    if (e.detail > 1 || !armed || sent) return
    if (ctl.decide(a.approvalId, decision)) setSent(decision)
  }
  return (
    <section class={`approval${here ? '' : ' elsewhere'}`} aria-label={`Approval needed: ${a.summary}`}>
      <header>
        <Icon.alert />
        <h3>{here ? 'Approval needed' : 'Waiting for an answer'}</h3>
        {/* Nothing happens when the time is up: the question stays open in its own window. */}
        {a.inWindow ? null : <span class="left">{remaining(a.expiresAt - now)} left</span>}
      </header>
      <div class="body">
        <p class="who">
          <Avatar agentId={a.agentId} size="s" />
          <span>
            <b>{agent?.name ?? 'An agent'}</b> on <b>{machine}</b> wants to {card.wants}
          </span>
        </p>
        <ApprovalFields
          fields={card.fields}
          onRead={(index) => setUnread((u) => (u.includes(index) ? u.filter((i) => i !== index) : u))}
        />
        {card.reasons.length > 0 || a.triggeredByLabel ? (
          <ul class="why">
            {card.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
            {a.triggeredByLabel === OPERATOR_LABEL ? <li>Started by your message</li> : null}
            {a.triggeredByLabel && a.triggeredByLabel !== OPERATOR_LABEL ? (
              <li>
                Started by a message from <b>{a.triggeredByLabel}</b>
              </li>
            ) : null}
          </ul>
        ) : null}
        {card.blocked ? <p class="blocked">{card.blocked}</p> : null}
        {card.command ? <CopyBox text={card.command} label="Command that allows it" /> : null}
        {here ? (
          <div class="actions">
            {card.blocked ? null : (
              <button
                type="button"
                class="btn go"
                disabled={!armed || sent !== null || cut}
                aria-describedby={cut ? hintId : undefined}
                onClick={(e) => decide(e, 'allow')}
              >
                {sent === 'allow' ? 'Allowing…' : 'Allow once'}
              </button>
            )}
            <button
              type="button"
              class="btn"
              disabled={!armed || sent !== null}
              onClick={(e) => decide(e, 'deny')}
            >
              {sent === 'deny' ? 'Denying…' : 'Deny'}
            </button>
            {cut && !card.blocked ? (
              <p class="help" id={hintId}>
                Scroll the text to its end to allow this.
              </p>
            ) : null}
            {card.also ? <p class="help">{card.also}</p> : null}
          </div>
        ) : null}
      </div>
    </section>
  )
}
