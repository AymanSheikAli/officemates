// Inspector card for the clicked agent: identity, machine, status, recent talk, level and a message box.

import { useEffect, useState } from 'preact/hooks'
import type { Level } from '../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../app/context'
import { fallbackColor } from '../office/appearance'
import { isDozing, isPresent, levelOf, pendingApprovalFor } from '../state/selectors'
import { ACTIVITY_COLOR, ago, clockTime, stateLabel } from './format'
import { IconClose, IconSend } from './icons'

export function Inspector(props: { agentId: string }) {
  const ctl = useCtl()
  const now = useNow(ctl)
  const agent = useOffice((s) => s.agents.get(props.agentId))
  const machine = useOffice((s) => (agent ? s.machines.get(agent.deviceId) : undefined))
  const present = useOffice((s) => (agent ? isPresent(s, agent) : false))
  const level = useOffice((s) => levelOf(s, props.agentId))
  const approval = useOffice((s) => pendingApprovalFor(s, props.agentId))
  const recent = useOffice((s) =>
    s.messages
      .filter(
        (m) =>
          (m.from.kind === 'agent' && m.from.agentId === props.agentId) ||
          (m.to.kind === 'agent' && m.to.agentId === props.agentId),
      )
      .slice(-4),
  )
  const [text, setText] = useState('')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') ctl.select(null)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [ctl])
  if (!agent) return null
  const color = ctl.scene.colorOf(agent.agentId) ?? fallbackColor(agent.agentId)
  const st = agent.status
  const dozing = isDozing(agent, now)
  const send = () => {
    if (ctl.say({ kind: 'agent', agentId: agent.agentId }, text)) setText('')
  }
  return (
    <aside class="inspector glass" aria-label={`Agent ${agent.handle}`} data-chrome>
      <div class="insp-head">
        <span class="av lg" style={{ '--c': color }} aria-hidden="true" />
        <div style={{ minWidth: 0, flex: 1 }}>
          <h2>{agent.name}</h2>
          <div class="handle">{agent.handle}</div>
        </div>
        <button
          type="button"
          class="btn icon small ghost"
          aria-label="Close"
          onClick={() => ctl.select(null)}
        >
          <IconClose />
        </button>
      </div>
      <div class="insp-body">
        <div class="status-line">
          <span class={`pill ${present ? st.state : 'bad'}`}>{stateLabel(agent, dozing)}</span>
          {st.activity && st.state === 'working' ? (
            <span class="activity" title={st.activity.label}>
              <i style={{ '--k': ACTIVITY_COLOR[st.activity.kind] }} />
              <span>
                {st.activity.kind}: {st.activity.label}
              </span>
            </span>
          ) : null}
          <span class="hint" style={{ margin: 0 }}>
            since {ago(now - st.since)}
          </span>
        </div>
        {st.note ? (
          <div class="box" style={{ margin: '10px 0 0' }}>
            {st.note}
          </div>
        ) : null}
        {approval ? (
          <button
            type="button"
            class="btn small"
            style={{ marginTop: '10px' }}
            onClick={() => ctl.setTab('approvals')}
          >
            Waiting for approval: {approval.summary}
          </button>
        ) : null}
        <dl class="kv">
          <dt>Vendor</dt>
          <dd>
            {agent.vendor} · {agent.mode}
            {agent.model ? ` · ${agent.model}` : ''}
          </dd>
          {agent.role ? (
            <>
              <dt>Role</dt>
              <dd>{agent.role}</dd>
            </>
          ) : null}
          <dt>Machine</dt>
          <dd>
            {machine?.name ?? 'unknown'} {machine ? (machine.online ? '· online' : '· offline') : ''}
          </dd>
          {agent.cwd ? (
            <>
              <dt>Folder</dt>
              <dd class="mono" style={{ fontSize: '11px' }}>
                {agent.cwd}
              </dd>
            </>
          ) : null}
          {agent.project ? (
            <>
              <dt>Project</dt>
              <dd>{agent.project}</dd>
            </>
          ) : null}
          <dt>Level</dt>
          <dd>
            <select
              class="input"
              style={{ padding: '4px 8px', width: 'auto' }}
              aria-label="Agent level"
              value={level ?? agent.level}
              onChange={(e) => ctl.setLevel(agent.agentId, (e.target as HTMLSelectElement).value as Level)}
            >
              <option value="observe">Observe</option>
              <option value="collaborate">Collaborate</option>
              <option value="trusted">Trusted</option>
            </select>
          </dd>
        </dl>
        {recent.length > 0 && (
          <>
            <div class="section-h">Recent</div>
            <ul class="recent">
              {recent.map((m) => (
                <li key={m.id}>
                  <b>
                    {m.from.kind === 'agent' && m.from.agentId === agent.agentId
                      ? `to ${m.toLabel}`
                      : `from ${m.from.kind === 'operator' ? 'you' : m.fromLabel}`}
                  </b>{' '}
                  · {clockTime(m.ts)}
                  <br />
                  {m.text.length > 200 ? `${m.text.slice(0, 197)}…` : m.text}
                </li>
              ))}
            </ul>
          </>
        )}
        <div class="say">
          <textarea
            aria-label={`Message ${agent.name}`}
            placeholder={
              present ? `Message ${agent.name}…` : `${agent.name} is offline; it gets this when it is back`
            }
            rows={2}
            value={text}
            maxLength={16384}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
          />
          <button
            type="button"
            class="btn primary icon"
            aria-label={`Send to ${agent.name}`}
            disabled={!text.trim()}
            onClick={send}
          >
            <IconSend />
          </button>
        </div>
      </div>
    </aside>
  )
}
