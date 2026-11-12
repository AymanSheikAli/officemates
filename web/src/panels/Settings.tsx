// Settings: pause all, agent levels, meeting brakes, rate limit, operator trust, theme, sign out.

import { useEffect, useState } from 'preact/hooks'
import type { Level } from '../../../src/shared/protocol'
import { useCtl, useOffice, useUi } from '../app/context'
import { sortedAgents } from '../state/selectors'

const LEVELS: { id: Level; label: string; help: string }[] = [
  { id: 'observe', label: 'Observe', help: 'reads and talks, risky actions always ask' },
  { id: 'collaborate', label: 'Collaborate', help: 'works on requests from colleagues, risky actions ask' },
  { id: 'trusted', label: 'Trusted', help: 'acts on colleague requests without asking for routine work' },
]

export function SettingsTab() {
  const ctl = useCtl()
  const policy = useOffice((s) => s.policy)
  const agents = useOffice((s) => sortedAgents(s))
  const pref = useUi((u) => u.themePref)
  const [brakes, setBrakes] = useState(policy?.meeting ?? { maxTurns: 40, maxMinutes: 30, idleMinutes: 10 })
  const [rate, setRate] = useState(policy?.rate.perAgentPerMinute ?? 20)
  useEffect(() => {
    if (policy) {
      setBrakes(policy.meeting)
      setRate(policy.rate.perAgentPerMinute)
    }
  }, [policy])
  if (!policy) return <div class="empty">Waiting for the hub…</div>
  const dirty =
    brakes.maxTurns !== policy.meeting.maxTurns ||
    brakes.maxMinutes !== policy.meeting.maxMinutes ||
    brakes.idleMinutes !== policy.meeting.idleMinutes ||
    rate !== policy.rate.perAgentPerMinute
  const num = (v: string, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(v) || lo)))
  return (
    <>
      <div class="card-sec">
        <div class="bigpause">
          <p>
            {policy.paused
              ? 'Agents are paused: the hub holds every agent-to-agent message until you resume.'
              : 'Pause stops every agent-to-agent message at once. Your own messages still go through.'}
          </p>
          <button
            type="button"
            class={`btn ${policy.paused ? 'go' : 'stop'}`}
            onClick={() => ctl.control(policy.paused ? 'resume' : 'pause')}
          >
            {policy.paused ? 'Resume all' : 'Pause all'}
          </button>
        </div>
      </div>
      <div class="card-sec">
        <h3>Agent levels</h3>
        <div class="field">
          <label for="deflevel">New agents start as</label>
          <select
            id="deflevel"
            class="input"
            value={policy.defaultLevel}
            onChange={(e) => ctl.setPolicy({ defaultLevel: (e.target as HTMLSelectElement).value as Level })}
          >
            {LEVELS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}: {l.help}
              </option>
            ))}
          </select>
        </div>
        {agents.length > 0 && (
          <div class="levels">
            {agents.map((a) => (
              <div key={a.agentId} class="lv">
                <span class="name" title={a.handle}>
                  {a.handle}
                </span>
                <select
                  class="input"
                  aria-label={`Level for ${a.handle}`}
                  value={policy.agents[a.agentId] ?? a.level}
                  onChange={(e) => ctl.setLevel(a.agentId, (e.target as HTMLSelectElement).value as Level)}
                >
                  {LEVELS.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
        )}
      </div>
      <div class="card-sec">
        <h3>Meeting brakes</h3>
        <div class="grid3">
          <div class="field">
            <label for="mt">Max turns</label>
            <input
              id="mt"
              class="input"
              type="number"
              min={2}
              max={500}
              value={brakes.maxTurns}
              onInput={(e) =>
                setBrakes({ ...brakes, maxTurns: num((e.target as HTMLInputElement).value, 2, 500) })
              }
            />
          </div>
          <div class="field">
            <label for="mm">Max minutes</label>
            <input
              id="mm"
              class="input"
              type="number"
              min={1}
              max={1440}
              value={brakes.maxMinutes}
              onInput={(e) =>
                setBrakes({ ...brakes, maxMinutes: num((e.target as HTMLInputElement).value, 1, 1440) })
              }
            />
          </div>
          <div class="field">
            <label for="mi">Idle minutes</label>
            <input
              id="mi"
              class="input"
              type="number"
              min={1}
              max={1440}
              value={brakes.idleMinutes}
              onInput={(e) =>
                setBrakes({ ...brakes, idleMinutes: num((e.target as HTMLInputElement).value, 1, 1440) })
              }
            />
          </div>
        </div>
        <div class="field">
          <label for="rate">Messages per agent per minute</label>
          <input
            id="rate"
            class="input"
            type="number"
            min={1}
            max={600}
            value={rate}
            onInput={(e) => setRate(num((e.target as HTMLInputElement).value, 1, 600))}
          />
          <span class="help">
            Meetings end on whichever brake trips first; a rate limit stops runaway chatter.
          </span>
        </div>
        <button
          type="button"
          class="btn primary small"
          disabled={!dirty}
          onClick={() => ctl.setPolicy({ meeting: brakes, rate: { perAgentPerMinute: rate } })}
        >
          Save brakes
        </button>
      </div>
      <div class="card-sec">
        <h3>Your messages to agents count as</h3>
        <div class="field" role="radiogroup" aria-label="Operator trust">
          {(
            [
              ['user', 'The user', 'agents treat what you write like instructions from their own user'],
              ['peer', 'A colleague', 'agents weigh it like a message from another agent'],
            ] as const
          ).map(([id, label, help]) => (
            <label
              key={id}
              class="row"
              style={{ fontSize: '13px', alignItems: 'flex-start', flexWrap: 'nowrap' }}
            >
              <input
                type="radio"
                name="trust"
                checked={policy.operatorTrust === id}
                onChange={() => ctl.setPolicy({ operatorTrust: id })}
              />
              <span>
                <b>{label}</b>
                <span class="help" style={{ display: 'block' }}>
                  {help}
                </span>
              </span>
            </label>
          ))}
        </div>
      </div>
      <div class="card-sec">
        <h3>Appearance</h3>
        <div class="row">
          {(['auto', 'day', 'night'] as const).map((p) => (
            <button
              key={p}
              type="button"
              class="chip-btn"
              aria-pressed={pref === p}
              onClick={() => ctl.setThemePref(p)}
            >
              {p === 'auto' ? 'Follow the system' : p === 'day' ? 'Day' : 'Night'}
            </button>
          ))}
        </div>
      </div>
      {ctl.transport.mode === 'live' && (
        <div class="row">
          <span class="sp" />
          <button type="button" class="btn small" onClick={() => void ctl.logout()}>
            Sign out
          </button>
        </div>
      )}
    </>
  )
}
