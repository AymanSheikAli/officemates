// The computers in the office: who may be in it, and what each allows.

import { useState } from 'preact/hooks'
import { NAME_PATTERN } from '../../../../src/shared/ids'
import { LINK_PLATFORM, type MachineInfo } from '../../../../src/shared/protocol'
import { CHAT_VERSION, isAtLeast } from '../../../../src/shared/version'
import { useCtl, useNow, useOffice } from '../../app/context'
import { agentsOf, machinesForPanel } from '../../state/selectors'
import { ago, count } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { Confirm } from '../AgentDialog'
import { LetIn } from '../connect/ConnectComputer'
import { allows } from '../levels'

const PLATFORMS: Record<string, string> = { darwin: 'Mac', linux: 'Linux', win32: 'Windows' }

function Computer(props: { machine: MachineInfo }) {
  const ctl = useCtl()
  const now = useNow(15_000)
  const { machine } = props
  const agents = useOffice((s) => agentsOf(s, machine.deviceId).filter((a) => a.online).length)
  const [name, setName] = useState<string | null>(null)
  const rename = async () => {
    if (name === null || name === machine.name) return setName(null)
    if (!NAME_PATTERN.test(name))
      return ctl.toast('warn', 'Use small letters, numbers and dashes for the name of a computer.')
    const r = await ctl.api.renameMachine(machine.deviceId, name)
    if (r.ok) setName(null)
    else ctl.toast('error', r.error ?? 'The name could not be changed.')
  }
  const remove = async () => {
    const r = await ctl.api.machine(machine.deviceId, 'revoke')
    if (!r.ok) ctl.toast('error', r.error ?? 'The computer could not be removed.')
  }
  const old = !isAtLeast(machine.version, CHAT_VERSION)
  return (
    <article class="card computer">
      <header>
        <span class={`dot ${machine.online ? 'working' : 'off'}`} />
        {name === null ? (
          <h3>{machine.name}</h3>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void rename()
            }}
          >
            <input
              class="input"
              aria-label={`New name for ${machine.name}`}
              value={name}
              maxLength={48}
              spellcheck={false}
              onInput={(e) => setName(e.currentTarget.value.trim().toLowerCase())}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setName(null)
              }}
            />
            <button type="submit" class="btn small">
              Save
            </button>
          </form>
        )}
        <span class="hint">
          {machine.online ? count(agents, 'agent') : `Offline, last seen ${ago(now - machine.lastSeenAt)}`}
        </span>
      </header>
      {old ? (
        <p class="problem">
          It runs Officemates {machine.version}. Its AIs get your messages but cannot answer in the chat until
          it is updated.
        </p>
      ) : null}
      {machine.localPolicy ? <p>{allows(machine.localPolicy)}</p> : null}
      <details>
        <summary>
          <Icon.chevron />
          Details
        </summary>
        <dl class="facts">
          <div>
            <dt>Computer</dt>
            <dd>
              {machine.hostname}, {PLATFORMS[machine.platform] ?? machine.platform}
            </dd>
          </div>
          <div>
            <dt>Officemates</dt>
            <dd>{machine.version}</dd>
          </div>
          <div>
            <dt>Fingerprint</dt>
            <dd>
              <code>{machine.fingerprint}</code>
            </dd>
          </div>
        </dl>
        <div class="actions">
          <button type="button" class="btn small" onClick={() => setName(machine.name)}>
            Rename
          </button>
          <Confirm label="Remove" sure={`Yes, remove ${machine.name}`} onConfirm={() => void remove()}>
            Its AIs leave the office at once.
          </Confirm>
        </div>
      </details>
    </article>
  )
}

export function Computers() {
  const ctl = useCtl()
  const all = useOffice((s) => machinesForPanel(s).filter((m) => m.platform !== LINK_PLATFORM))
  const pending = all.filter((m) => m.status === 'pending')
  const members = all.filter((m) => m.status === 'approved')
  return (
    <>
      <div class="section-head">
        <p>Computers that run Claude Code for this office.</p>
        <button
          type="button"
          class="btn primary"
          onClick={() => ctl.open({ kind: 'connect', way: 'computer' })}
        >
          <Icon.plus />
          Connect a computer
        </button>
      </div>
      {pending.map((m) => (
        <div key={m.deviceId} class="card">
          <LetIn machine={m} />
        </div>
      ))}
      {members.map((m) => (
        <Computer key={m.deviceId} machine={m} />
      ))}
      {members.length > 0 ? (
        <p class="help">
          Only somebody at the computer can change what it allows. Run <code>officemates allow read</code> or{' '}
          <code>officemates allow work</code> there.
        </p>
      ) : null}
      {all.length === 0 ? <p class="help">No computer is connected yet.</p> : null}
    </>
  )
}
