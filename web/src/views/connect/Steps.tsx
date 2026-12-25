import type { ComponentChildren } from 'preact'
import { Icon } from '../../ui/icons'

/** Numbered steps; those that are done get a tick, those that come later are quiet. */
export function Steps(props: { children: ComponentChildren }) {
  return <ol class="steps">{props.children}</ol>
}

export function Step(props: {
  title: string
  state: 'done' | 'now' | 'later'
  children?: ComponentChildren
}) {
  return (
    <li class={props.state} aria-current={props.state === 'now' ? 'step' : undefined}>
      <span class="mark">{props.state === 'done' ? <Icon.check /> : null}</span>
      <div>
        <h3>{props.title}</h3>
        {props.state === 'later' ? null : props.children}
      </div>
    </li>
  )
}

/** Something this page waits for and notices by itself. */
export function Listening(props: { children: ComponentChildren }) {
  return (
    <p class="listening" role="status">
      <i class="pulse" aria-hidden="true" />
      <span>{props.children}</span>
    </p>
  )
}
