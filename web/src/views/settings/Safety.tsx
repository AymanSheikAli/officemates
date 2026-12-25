// What agents may do, and when the hub steps in by itself.

import { useEffect, useState } from 'preact/hooks'
import type { PolicyBundle } from '../../../../src/shared/protocol'
import { useConnected, useCtl, useOffice } from '../../app/context'
import { Choice, Switch } from '../../ui/Switch'
import { LEVELS } from '../levels'

interface Limits {
  maxTurns: number
  maxMinutes: number
  idleMinutes: number
  perMinute: number
}

const FIELDS: readonly { key: keyof Limits; label: string; unit: string; min: number; max: number }[] = [
  { key: 'maxTurns', label: 'A meeting ends after', unit: 'turns', min: 2, max: 500 },
  { key: 'maxMinutes', label: 'or after', unit: 'minutes', min: 1, max: 1440 },
  { key: 'idleMinutes', label: 'or when nobody speaks for', unit: 'minutes', min: 1, max: 1440 },
  { key: 'perMinute', label: 'One agent can send', unit: 'messages a minute', min: 1, max: 600 },
]

const limitsOf = (p: PolicyBundle): Limits => ({ ...p.meeting, perMinute: p.rate.perAgentPerMinute })

function LimitForm(props: { policy: PolicyBundle }) {
  const ctl = useCtl()
  const saved = limitsOf(props.policy)
  const [text, setText] = useState<Partial<Record<keyof Limits, string>>>({})
  // The hub's answer replaces what was typed.
  useEffect(() => setText({}), [JSON.stringify(saved)])
  const value = (k: keyof Limits): number => (text[k] === undefined ? saved[k] : Number(text[k]))
  const bad = FIELDS.find((f) => {
    const v = value(f.key)
    return !Number.isInteger(v) || v < f.min || v > f.max
  })
  const changed = FIELDS.some((f) => value(f.key) !== saved[f.key])
  const save = () => {
    const { perMinute, ...meeting } = Object.fromEntries(
      FIELDS.map((f) => [f.key, value(f.key)]),
    ) as unknown as Limits
    ctl.setPolicy({ meeting, rate: { perAgentPerMinute: perMinute } })
  }
  return (
    <form
      class="limits"
      onSubmit={(e) => {
        e.preventDefault()
        if (!bad) save()
      }}
    >
      {FIELDS.map((f) => (
        <label key={f.key}>
          <span>{f.label}</span>
          <input
            class="input"
            type="number"
            inputMode="numeric"
            min={f.min}
            max={f.max}
            value={text[f.key] ?? String(saved[f.key])}
            aria-invalid={bad?.key === f.key}
            onInput={(e) => setText({ ...text, [f.key]: e.currentTarget.value })}
          />
          <span>{f.unit}</span>
        </label>
      ))}
      {bad ? (
        <p class="problem" role="alert">
          Pick a number from {bad.min} to {bad.max}.
        </p>
      ) : null}
      <button type="submit" class="btn" disabled={!changed || bad !== undefined}>
        Save
      </button>
    </form>
  )
}

export function Safety() {
  const ctl = useCtl()
  const policy = useOffice((s) => s.policy)
  const connected = useConnected()
  if (!policy) return <p class="help">Loading…</p>
  return (
    <>
      <section class="card">
        <Switch
          label="Pause everything"
          help="Holds every message, between agents and from you, until you switch it off again. Nothing gets lost."
          on={policy.paused}
          disabled={!connected}
          onChange={(on) => ctl.pause(on)}
        />
      </section>
      <section class="card">
        <Choice
          legend="What new agents may do when another agent asks"
          value={policy.defaultLevel}
          disabled={!connected}
          options={LEVELS}
          onChange={(defaultLevel) => ctl.setPolicy({ defaultLevel })}
        />
        <p class="help">
          You can change it for one agent in its details. A computer can allow less than this, never more.
        </p>
      </section>
      <section class="card">
        <Choice
          legend="What you write in the chat counts as"
          value={policy.operatorTrust}
          disabled={!connected}
          options={[
            {
              value: 'user',
              label: 'Typed by you',
              help: 'On computers set to “allow work”. All others treat it as a request from an agent.',
            },
            {
              value: 'peer',
              label: 'A request from an agent',
              help: 'Everywhere, whatever the computer allows.',
            },
          ]}
          onChange={(operatorTrust) => ctl.setPolicy({ operatorTrust })}
        />
      </section>
      <section class="card">
        <h2>Limits</h2>
        <p class="help">They stop agents that talk in circles.</p>
        <LimitForm policy={policy} />
      </section>
    </>
  )
}
