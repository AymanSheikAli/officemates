import type { ComponentChildren } from 'preact'
import { useId, useRef } from 'preact/hooks'

// Both show what is so, never what was clicked: a click asks for the change, and the sign moves when the
// change has happened. Otherwise a switch could say "paused" while the agents go on.

/** An on/off setting with its explanation. */
export function Switch(props: {
  label: string
  help?: ComponentChildren
  on: boolean
  disabled?: boolean
  onChange(on: boolean): void
}) {
  const help = useId()
  return (
    <label class="switch-row">
      <span>
        <b>{props.label}</b>
        {props.help ? (
          <span class="help" id={help}>
            {props.help}
          </span>
        ) : null}
      </span>
      <input
        type="checkbox"
        role="switch"
        class="switch"
        checked={props.on}
        aria-checked={props.on}
        disabled={props.disabled}
        aria-describedby={props.help ? help : undefined}
        onChange={(e) => {
          e.currentTarget.checked = props.on
          props.onChange(!props.on)
        }}
      />
    </label>
  )
}

/** One of a few, each with a line that says what it means. */
export function Choice<T extends string>(props: {
  legend: string
  hideLegend?: boolean
  value: T
  options: readonly { value: T; label: string; help?: string }[]
  disabled?: boolean
  onChange(value: T): void
}) {
  const name = useId()
  const shown = useRef<HTMLInputElement>(null)
  return (
    <fieldset class="choice" disabled={props.disabled}>
      <legend class={props.hideLegend ? 'sr-only' : ''}>{props.legend}</legend>
      {props.options.map((o) => (
        <label key={o.value} class={o.value === props.value ? 'on' : ''}>
          <input
            ref={o.value === props.value ? shown : undefined}
            type="radio"
            name={name}
            checked={o.value === props.value}
            onChange={() => {
              if (shown.current) shown.current.checked = true
              props.onChange(o.value)
            }}
          />
          <span>
            <b>{o.label}</b>
            {o.help ? <span class="help">{o.help}</span> : null}
          </span>
        </label>
      ))}
    </fieldset>
  )
}
