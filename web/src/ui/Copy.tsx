// Text to take somewhere else, with a button that copies it.

import { useEffect, useRef, useState } from 'preact/hooks'
import { Icon } from './icons'

async function toClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Pages on plain http have no clipboard API. The old way still works there.
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    // Inside an open dialog, or the browser refuses to focus it.
    ;(document.querySelector('dialog[open]') ?? document.body).append(area)
    area.select()
    const done = document.execCommand('copy')
    area.remove()
    return done
  }
}

export function useCopy(): { state: 'idle' | 'copied' | 'failed'; copy(text: string): void } {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async (text: string) => {
    setState((await toClipboard(text)) ? 'copied' : 'failed')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setState('idle'), 1800)
  }
  return { state, copy: (text) => void copy(text) }
}

export function CopyButton(props: { text: string; label?: string; primary?: boolean }) {
  const { state, copy } = useCopy()
  const label = props.label ?? 'Copy'
  return (
    <button
      type="button"
      class={`btn small${props.primary ? ' primary' : ''}`}
      onClick={() => copy(props.text)}
    >
      {state === 'copied' ? <Icon.check /> : <Icon.copy />}
      <span aria-live="polite">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Select and copy it by hand' : label}
      </span>
    </button>
  )
}

/** A command or a piece of configuration to paste somewhere. */
export function CopyBox(props: { text: string; label: string; primary?: boolean }) {
  return (
    <section class="copy-box" aria-label={props.label}>
      <CopyButton text={props.text} {...(props.primary ? { primary: true } : {})} />
      <pre>
        <code>{props.text}</code>
      </pre>
    </section>
  )
}
