// A dialog over the page. The browser's own <dialog> keeps the focus inside, closes on Escape and hides
// the rest from screen readers.

import type { ComponentChildren } from 'preact'
import { useEffect, useId, useRef } from 'preact/hooks'
import { Icon } from './icons'
import { Notices } from './Notices'

export function Dialog(props: {
  title: string
  onClose(): void
  wide?: boolean
  children: ComponentChildren
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const title = useId()
  /** The press began outside: marking text and letting go there is not a click beside the dialog. */
  const outside = useRef(false)
  const typedIn = useRef(new Set<HTMLInputElement | HTMLTextAreaElement>())
  /** A stray click must not cost what somebody typed, or what is shown only once (`data-once`). */
  const holds = (): boolean =>
    [...typedIn.current].some((el) => el.isConnected && el.value.trim() !== '') ||
    ref.current?.querySelector('[data-once]') !== null
  useEffect(() => {
    const d = ref.current
    d?.showModal()
    return () => d?.close()
  }, [])
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: a click beside the dialog is a shortcut for the mouse; Escape and the close button do the same from the keyboard
    <dialog
      ref={ref}
      class={`dialog${props.wide ? ' wide' : ''}`}
      aria-labelledby={title}
      onCancel={(e) => {
        e.preventDefault()
        props.onClose()
      }}
      onInput={(e) => {
        const el = e.target
        if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type === 'text'))
          typedIn.current.add(el)
      }}
      onPointerDown={(e) => {
        outside.current = e.target === ref.current
      }}
      onClick={(e) => {
        if (e.target === ref.current && outside.current && !holds()) props.onClose()
      }}
    >
      <div class="dialog-box">
        <header>
          <h2 id={title}>{props.title}</h2>
          <button type="button" class="btn icon quiet" aria-label="Close" onClick={props.onClose}>
            <Icon.close />
          </button>
        </header>
        <Notices />
        <div class="dialog-body">{props.children}</div>
      </div>
    </dialog>
  )
}
