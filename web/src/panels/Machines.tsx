// Machines: invite (copyable join command), pending approvals, fingerprints, approve / revoke / rename.

import { useEffect, useState } from 'preact/hooks'
import type { MachineInfo } from '../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../app/context'
import type { Invite } from '../net/api'
import { agentsOf, machinesForPanel } from '../state/selectors'
import { ago } from './format'
import { IconCopy, IconPlus } from './icons'

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function MachineItem(props: { m: MachineInfo }) {
  const ctl = useCtl()
  const now = useNow(ctl, 5000)
  const agents = useOffice((s) => agentsOf(s, props.m.deviceId))
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(props.m.name)
  const m = props.m
  const act = async (action: 'approve' | 'revoke') => {
    setBusy(true)
    const r = await ctl.api.machine(m.deviceId, action)
    setBusy(false)
    setConfirm(false)
    if (!r.ok) ctl.toast('error', r.error ?? `Could not ${action} ${m.name}`)
    else ctl.toast('info', action === 'approve' ? `${m.name} can join the office` : `${m.name} was revoked`)
  }
  const rename = async () => {
    setBusy(true)
    const r = await ctl.api.rename(m.deviceId, name)
    setBusy(false)
    if (!r.ok) ctl.toast('error', r.error ?? 'Rename failed')
    else setRenaming(false)
  }
  return (
    <div class={`item${m.status === 'pending' ? ' warn' : ''}`}>
      <div class="top">
        <span class={`dot${m.online ? ' on' : ''}`} title={m.online ? 'online' : 'offline'} />
        {renaming ? (
          <input
            class="input"
            style={{ padding: '4px 8px' }}
            value={name}
            aria-label="New machine name"
            maxLength={48}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void rename()
              if (e.key === 'Escape') setRenaming(false)
            }}
          />
        ) : (
          <span class="title">{m.name}</span>
        )}
        <span class="sp" style={{ flex: 1 }} />
        <span class={`pill ${m.status}`}>{m.status}</span>
      </div>
      <div class="meta">
        <span>{m.hostname}</span>
        <span>{m.platform}</span>
        <span>v{m.version}</span>
        <span>{m.online ? 'online now' : `seen ${ago(now - m.lastSeenAt)}`}</span>
        <span>
          {agents.length} agent{agents.length === 1 ? '' : 's'}
        </span>
      </div>
      <div class="meta" style={{ alignItems: 'center' }}>
        <span>Fingerprint</span>
        <span class="fp" title="Compare with `officemates status` on that machine">
          {m.fingerprint}
        </span>
      </div>
      <div class="actions">
        {m.status === 'pending' && (
          <button type="button" class="btn small go" disabled={busy} onClick={() => act('approve')}>
            Approve
          </button>
        )}
        {m.status !== 'revoked' &&
          (confirm ? (
            <>
              <button type="button" class="btn small stop" disabled={busy} onClick={() => act('revoke')}>
                Yes, revoke {m.name}
              </button>
              <button type="button" class="btn small" onClick={() => setConfirm(false)}>
                Keep
              </button>
            </>
          ) : (
            <button type="button" class="btn small danger" onClick={() => setConfirm(true)}>
              {m.status === 'pending' ? 'Reject' : 'Revoke'}
            </button>
          ))}
        {m.status !== 'revoked' &&
          (renaming ? (
            <button type="button" class="btn small" disabled={busy} onClick={rename}>
              Save name
            </button>
          ) : (
            <button
              type="button"
              class="btn small ghost"
              onClick={() => {
                setName(m.name)
                setRenaming(true)
              }}
            >
              Rename
            </button>
          ))}
      </div>
    </div>
  )
}

export function MachinesTab() {
  const ctl = useCtl()
  const machines = useOffice((s) => machinesForPanel(s))
  return (
    <>
      <div class="row" style={{ marginBottom: '12px' }}>
        <button type="button" class="btn primary" onClick={() => ctl.ui.set({ modal: { kind: 'invite' } })}>
          <IconPlus />
          Invite a machine
        </button>
      </div>
      {machines.length === 0 ? (
        <div class="empty">No machines yet. Invite one and run the join command on it.</div>
      ) : (
        <div class="list">
          {machines.map((m) => (
            <MachineItem key={m.deviceId} m={m} />
          ))}
        </div>
      )}
    </>
  )
}

export function InviteModal() {
  const ctl = useCtl()
  const now = useNow(ctl)
  const [autoApprove, setAutoApprove] = useState(true)
  const [ttl, setTtl] = useState(15)
  const [invite, setInvite] = useState<Invite | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const create = async () => {
    setBusy(true)
    setError(null)
    const r = await ctl.api.invite({ autoApprove, ttlMinutes: ttl })
    setBusy(false)
    if (r.ok && r.data) setInvite(r.data)
    else setError(r.error ?? 'Could not create an invite')
  }
  useEffect(() => {
    void create()
    // first code with the defaults; the options below can mint a new one
  }, [])
  const left = invite ? invite.expiresAt - now : 0
  return (
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="invite-h">
      <h2 id="invite-h">Invite a machine</h2>
      <p>Run this on the machine you want to add. The code works once and expires soon.</p>
      {invite ? (
        <>
          <div class="code-big">
            <span class="sr-only">Invite code </span>
            {invite.code}
          </div>
          <div class="cmd">
            <code>{invite.joinCommand}</code>
            <button
              type="button"
              class="btn"
              onClick={async () => {
                if (await copy(invite.joinCommand)) {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1600)
                } else ctl.toast('warn', 'Copy failed. Select the command and copy it by hand.')
              }}
            >
              <IconCopy />
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div class="hint">
            {left > 0
              ? `Expires in ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`
              : 'This code has expired. Make a new one.'}
          </div>
        </>
      ) : (
        <p>{error ?? 'Creating a code…'}</p>
      )}
      <div class="card-sec" style={{ marginTop: '14px' }}>
        <label class="row" style={{ fontSize: '13px', fontWeight: 650 }}>
          <input
            type="checkbox"
            checked={autoApprove}
            onChange={(e) => setAutoApprove((e.target as HTMLInputElement).checked)}
          />
          Let it in right away (otherwise you approve it here)
        </label>
        <div class="row" style={{ marginTop: '10px' }}>
          <label for="ttl" style={{ fontSize: '13px', fontWeight: 650 }}>
            Valid for
          </label>
          <select
            id="ttl"
            class="input"
            style={{ width: 'auto' }}
            value={String(ttl)}
            onChange={(e) => setTtl(Number((e.target as HTMLSelectElement).value))}
          >
            <option value="15">15 minutes</option>
            <option value="60">1 hour</option>
            <option value="1440">1 day</option>
          </select>
          <span class="sp" />
          <button type="button" class="btn" disabled={busy} onClick={create}>
            New code
          </button>
        </div>
      </div>
      <div class="row">
        <span class="sp" />
        <button type="button" class="btn primary" onClick={() => ctl.ui.set({ modal: null })}>
          Done
        </button>
      </div>
    </div>
  )
}
