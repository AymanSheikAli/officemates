// HUD (hub name, connection, live counters), toolbar (theme, pause all, panel), banners, legend, toasts.

import { useEffect, useRef, useState } from 'preact/hooks'
import { useCtl, useOffice, useUi } from '../app/context'
import type { ThemePref } from '../app/controller'
import { counters } from '../state/selectors'
import { IconAuto, IconMoon, IconPanel, IconPause, IconPlay, IconSun } from './icons'

const StatIcons = {
  machines: () => (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <rect x="2" y="3" width="12" height="7.5" rx="1.6" />
      <path d="M5.5 13.5h5" />
    </svg>
  ),
  agents: () => (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="8" cy="5" r="3" />
      <path d="M2.5 14c.5-3 2.6-4.6 5.5-4.6s5 1.6 5.5 4.6z" />
    </svg>
  ),
  meeting: () => (
    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <circle cx="4" cy="4" r="2" />
      <circle cx="8.5" cy="4.5" r="1.6" />
      <path d="M0.6 10.5c.4-2.2 1.8-3.3 3.4-3.3s3 1.1 3.4 3.3z" />
      <path d="M7.6 10.5c-.1-1.1-.5-2-1.1-2.6.6-.4 1.3-.6 2-.6 1.4 0 2.5 1 2.8 3.2z" />
    </svg>
  ),
  hand: () => (
    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="4.6" y="1" width="1.6" height="6" rx=".8" />
      <rect x="6.5" y="1.6" width="1.6" height="5.6" rx=".8" />
      <rect x="2.7" y="2.4" width="1.6" height="5" rx=".8" />
      <rect x="8.4" y="3" width="1.5" height="4.6" rx=".75" />
      <path d="M2.7 6.5h7.2v1.4c0 1.9-1.4 3.3-3.4 3.3-1.6 0-2.6-.8-3.3-2.2z" />
    </svg>
  ),
  join: () => (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <path d="M8 3v10M3 8h10" />
    </svg>
  ),
}

function Stat(props: {
  n: number
  label: string
  icon: keyof typeof StatIcons
  on?: boolean
  alert?: boolean
  onClick?: () => void
  title: string
}) {
  const Icon = StatIcons[props.icon]
  const prev = useRef(props.n)
  const [bump, setBump] = useState(false)
  useEffect(() => {
    if (prev.current !== props.n) {
      prev.current = props.n
      setBump(true)
      const id = setTimeout(() => setBump(false), 460)
      return () => clearTimeout(id)
    }
    return undefined
  }, [props.n])
  const cls = `stat${props.on ? ' on' : ''}${props.alert ? ' alert' : ''}${bump ? ' bump' : ''}`
  const body = (
    <>
      <span class="pip" style={props.on || props.alert ? undefined : { background: 'var(--sage)' }} />
      <span class="ico">
        <Icon />
      </span>
      <b>{props.n}</b>
      <span class="lbl">{props.label}</span>
    </>
  )
  return props.onClick ? (
    <button type="button" class={cls} onClick={props.onClick} title={props.title}>
      {body}
    </button>
  ) : (
    <div class={cls} title={props.title}>
      {body}
    </div>
  )
}

export function Hud() {
  const ctl = useCtl()
  const hubName = useOffice((s) => s.hub?.name ?? 'officemates')
  const c = useOffice((s) => counters(s))
  const conn = useOffice(() => ctl.store.conn)
  const connText =
    conn === 'live'
      ? 'live'
      : conn === 'fixture'
        ? 'fixture'
        : conn === 'offline'
          ? 'offline'
          : conn === 'reconnecting'
            ? 'reconnecting'
            : 'connecting'
  return (
    <header class="hud">
      <div class="brand" data-chrome>
        <div class="mark" aria-hidden="true" />
        <h1 title={hubName}>{hubName}</h1>
        <span class="conn" data-state={conn} role="status" aria-label={`Connection: ${connText}`}>
          <i />
          {connText}
        </span>
      </div>
      <div class="stats" aria-live="polite" data-chrome>
        <Stat
          icon="machines"
          n={c.machinesOnline}
          label={c.machinesOnline === 1 ? 'machine' : 'machines'}
          title={`${c.machinesOnline} of ${c.machinesApproved} machines online`}
          onClick={() => ctl.setTab('machines')}
        />
        <Stat
          icon="agents"
          n={c.agentsOnline}
          label={c.agentsOnline === 1 ? 'agent' : 'agents'}
          title={`${c.agentsOnline} agents in the office`}
        />
        <Stat
          icon="meeting"
          n={c.inMeetings}
          label="in meeting"
          on={c.inMeetings > 0}
          title={`${c.meetingsLive} live meetings`}
          onClick={() => ctl.setTab('feed')}
        />
        {c.approvalsPending > 0 && (
          <Stat
            icon="hand"
            n={c.approvalsPending}
            label={c.approvalsPending === 1 ? 'needs approval' : 'need approval'}
            alert
            title="Pending approvals"
            onClick={() => ctl.setTab('approvals')}
          />
        )}
        {c.machinesPending > 0 && (
          <Stat
            icon="join"
            n={c.machinesPending}
            label="waiting to join"
            alert
            title="Machines waiting for approval"
            onClick={() => ctl.setTab('machines')}
          />
        )}
      </div>
    </header>
  )
}

export function Toolbar() {
  const ctl = useCtl()
  const pref = useUi((u) => u.themePref)
  const panelOpen = useUi((u) => u.panelOpen)
  const narrow = useUi((u) => u.narrow)
  const paused = useOffice((s) => s.policy?.paused ?? false)
  const opts: [ThemePref, string, () => preact.JSX.Element][] = [
    ['auto', 'Auto', IconAuto],
    ['day', 'Day', IconSun],
    ['night', 'Night', IconMoon],
  ]
  return (
    <div class="toolbar" data-chrome>
      <button
        type="button"
        class={`btn pause${paused ? ' on' : ''}`}
        onClick={() => ctl.control(paused ? 'resume' : 'pause')}
        aria-pressed={paused}
        title={paused ? 'Resume all agents' : 'Pause every agent-to-agent message'}
      >
        {paused ? <IconPlay /> : <IconPause />}
        <span>{paused ? 'Resume all' : 'Pause all'}</span>
      </button>
      {narrow ? (
        (() => {
          const i = opts.findIndex(([id]) => id === pref)
          const cur = opts[i] ?? opts[0]
          const next = opts[(i + 1) % opts.length] ?? opts[0]
          if (!cur || !next) return null
          const Icon = cur[2]
          return (
            <button
              type="button"
              class="btn icon glass"
              aria-label={`Theme: ${cur[1]}. Switch to ${next[1]}`}
              onClick={() => ctl.setThemePref(next[0])}
            >
              <Icon />
            </button>
          )
        })()
      ) : (
        <fieldset class="seg glass">
          <legend class="sr-only">Theme</legend>
          {opts.map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              aria-pressed={pref === id}
              onClick={() => ctl.setThemePref(id)}
              title={`${label} theme`}
            >
              <Icon />
              <span>{label}</span>
            </button>
          ))}
        </fieldset>
      )}
      {!narrow && (
        <button
          type="button"
          class="btn icon glass"
          aria-pressed={panelOpen}
          aria-label={panelOpen ? 'Hide the side panel' : 'Show the side panel'}
          onClick={() => ctl.ui.set({ panelOpen: !panelOpen })}
        >
          <IconPanel />
        </button>
      )}
    </div>
  )
}

export function Banners() {
  const ctl = useCtl()
  const demo = useOffice((s) => s.demo)
  const paused = useOffice((s) => s.policy?.paused ?? false)
  const conn = useOffice(() => ctl.store.conn)
  const ready = useOffice((s) => s.ready)
  return (
    <div class="banners">
      {demo && (
        <div class="banner demo" role="note" data-chrome>
          <b>Demo</b> simulated agents
        </div>
      )}
      {paused && (
        <div class="banner paused" role="status" data-chrome>
          All agents paused
          <button type="button" class="btn small" onClick={() => ctl.control('resume')}>
            Resume
          </button>
        </div>
      )}
      {(conn === 'reconnecting' || conn === 'offline' || (conn === 'connecting' && !ready)) && (
        <div class="banner conn-lost" role="status" data-chrome>
          {conn === 'connecting'
            ? 'Connecting to the hub…'
            : conn === 'offline'
              ? 'Hub unreachable. Retrying…'
              : 'Connection lost. Reconnecting…'}
        </div>
      )}
    </div>
  )
}

export function Legend() {
  return (
    <div class="legend glass" aria-hidden="true" data-chrome>
      <span>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1" y="3.5" width="14" height="9" rx="4.5" fill="var(--card-solid)" stroke="var(--line)" />
          <path d="M5 6l3 2-3 2z" fill="var(--sage)" />
        </svg>
        tool call
      </span>
      <span>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1" y="3.5" width="14" height="9" rx="4.5" fill="var(--card-solid)" stroke="var(--line)" />
          <circle cx="5" cy="8" r="1.2" fill="var(--muted)" />
          <circle cx="8" cy="8" r="1.2" fill="var(--muted)" />
          <circle cx="11" cy="8" r="1.2" fill="var(--muted)" />
        </svg>
        thinking
      </span>
      <span>
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.3" stroke="#f5a524" stroke-width="1.4" opacity=".6" />
          <circle cx="8" cy="8" r="3.4" fill="#f5a524" />
        </svg>
        needs approval
      </span>
      <span class="opt">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <text x="3" y="12.5" font-size="11" font-weight="800" fill="var(--muted)" font-family="system-ui">
            z
          </text>
          <text x="9" y="8" font-size="7" font-weight="800" fill="var(--faint)" font-family="system-ui">
            z
          </text>
        </svg>
        idle
      </span>
      <span class="opt">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect
            x="1.5"
            y="4"
            width="13"
            height="9"
            rx="2"
            fill="var(--card-solid)"
            stroke="var(--muted)"
            stroke-width="1.1"
          />
          <path d="M2 4.6 8 9l6-4.4" fill="none" stroke="var(--muted)" stroke-width="1.1" />
        </svg>
        message
      </span>
      <span class="hint">drag · scroll · double-click to refit</span>
    </div>
  )
}

export function Toasts() {
  const ctl = useCtl()
  const toasts = useOffice((s) => s.toasts)
  useEffect(() => {
    if (!toasts.length) return undefined
    const oldest = toasts[0]
    if (!oldest) return undefined
    const life = oldest.level === 'error' ? 7000 : 5000
    // Age on the scene clock, so a fast-forwarded fixture does not replay stale toasts.
    const age = ctl.clock.wall(ctl.clock.now()) - oldest.at
    const id = setTimeout(() => ctl.store.dismissToast(oldest.id), Math.max(0, life - age))
    return () => clearTimeout(id)
  }, [toasts, ctl])
  return (
    <div class="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          class={`toast glass ${t.level}`}
          role={t.level === 'error' ? 'alert' : 'status'}
          data-chrome
        >
          <i />
          <span>{t.text}</span>
          <button type="button" class="x" aria-label="Dismiss" onClick={() => ctl.store.dismissToast(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

/** First run: an empty office says what to do next instead of showing bare floor. */
export function EmptyOffice() {
  const ctl = useCtl()
  const ready = useOffice((s) => s.ready)
  const c = useOffice((s) => counters(s))
  const panelOpen = useUi((u) => u.panelOpen)
  const narrow = useUi((u) => u.narrow)
  if (!ready || c.machinesApproved > 0) return null
  const waiting = c.machinesPending > 0
  return (
    <section
      class={`empty-office glass${panelOpen && !narrow ? ' beside-panel' : ''}`}
      aria-label="Getting started"
      data-chrome
    >
      <div class="mark empty-mark" aria-hidden="true" />
      <h2>{waiting ? 'A machine is waiting to join' : 'No machines yet'}</h2>
      <p>
        {waiting
          ? 'Approve it and its agents walk in through the door.'
          : 'Invite a machine: run one command on a computer with Claude Code or Codex, and its agents walk in here.'}
      </p>
      <button
        type="button"
        class="btn primary"
        onClick={() => (waiting ? ctl.setTab('machines') : ctl.ui.set({ modal: { kind: 'invite' } }))}
      >
        {waiting ? 'Review in Machines' : 'Invite a machine'}
      </button>
    </section>
  )
}
