// Connects a computer: one command to run there, then a check here that it really is that computer.

import { useEffect, useState } from 'preact/hooks'
import { INSTALL_COMMAND } from '../../../../src/shared/install'
import { LINK_PLATFORM, type MachineInfo } from '../../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../../app/context'
import type { Invite } from '../../net/api'
import { agentsOf } from '../../state/selectors'
import { CopyBox } from '../../ui/Copy'
import { countdown } from '../../ui/format'
import { Choice } from '../../ui/Switch'
import { OnlyHere, onlyHere } from './OnlyHere'
import { Listening, Step, Steps } from './Steps'

/** What is left to do on a computer that is connected. */
export const START_THERE =
  'Start Claude Code in a project, or restart sessions that are already open. They show up here.'

export function ConnectComputer() {
  const ctl = useCtl()
  const now = useNow()
  const [allow, setAllow] = useState<'read' | 'work'>('read')
  const [invite, setInvite] = useState<Invite | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Computers that were here before this dialog opened are not the new one, unless one is picked. */
  const [before] = useState(() => new Set(ctl.store.get().machines.keys()))
  const [picked, setPicked] = useState<string | null>(null)
  const machines = useOffice((s) =>
    [...s.machines.values()].filter((m) => m.status !== 'revoked' && m.platform !== LINK_PLATFORM),
  )
  const machine =
    machines.find((m) => m.deviceId === picked) ?? machines.findLast((m) => !before.has(m.deviceId))
  const waiting = machines.filter((m) => m.status === 'pending' && before.has(m.deviceId))

  const create = async () => {
    setError(null)
    const r = await ctl.api.invite({})
    if (r.ok && r.data) setInvite(r.data)
    else setError(r.error ?? 'The office did not make a code.')
  }
  useEffect(() => {
    void create()
  }, [])

  const left = invite ? invite.expiresAt - now : 0
  const command = invite ? `${INSTALL_COMMAND} && ${invite.joinCommand} --allow ${allow}` : ''
  const joined = machine?.status === 'approved'
  return (
    <Steps>
      <Step title="Run this on that computer" state={machine ? 'done' : 'now'}>
        {machine ? null : (
          <>
            <Choice
              legend="What may the messages you write here do on it?"
              value={allow}
              onChange={(v) => setAllow(v)}
              options={[
                {
                  value: 'read',
                  label: 'Ask questions',
                  help: 'It answers. Every change a message leads to asks on that computer first.',
                },
                {
                  value: 'work',
                  label: 'Give it work',
                  help: 'What you write here counts as typed by you on that computer. When it asks for permission, you can answer here.',
                },
              ]}
            />
            {invite && left > 0 ? (
              <>
                {onlyHere(command) ? <OnlyHere /> : null}
                <CopyBox text={command} label="Command to run on the computer" primary={!onlyHere(command)} />
                <p class="help">
                  It installs Officemates and joins this office. It needs Node.js 22.13 or newer. The code in
                  it works once, for {countdown(left)} more.
                </p>
              </>
            ) : error || invite ? (
              <p class="help">
                {error ?? 'The code has expired.'}{' '}
                <button type="button" class="btn small" onClick={() => void create()}>
                  Make a new code
                </button>
              </p>
            ) : (
              <p class="help">Making a code…</p>
            )}
            <Listening>This page notices when the computer reports in.</Listening>
            {waiting.map((m) => (
              <p key={m.deviceId}>
                <b>{m.name}</b> already waits to be let in.{' '}
                <button type="button" class="link" onClick={() => setPicked(m.deviceId)}>
                  Check it
                </button>
              </p>
            ))}
          </>
        )}
      </Step>
      <Step title="Check that it is the right one" state={joined ? 'done' : machine ? 'now' : 'later'}>
        {machine && !joined ? <LetIn machine={machine} /> : null}
      </Step>
      <Step title="Start Claude Code there" state={joined ? 'now' : 'later'}>
        {machine ? <Arrived machine={machine} /> : null}
      </Step>
    </Steps>
  )
}

/** The question whether a computer may join, also shown on "Needs you" and in the settings. */
export function LetIn(props: { machine: MachineInfo }) {
  const ctl = useCtl()
  const { machine } = props
  const [busy, setBusy] = useState(false)
  const act = async (action: 'approve' | 'revoke') => {
    setBusy(true)
    const r = await ctl.api.machine(machine.deviceId, action)
    setBusy(false)
    if (!r.ok) ctl.toast('error', r.error ?? 'That did not work. Try again.')
  }
  return (
    <div class="let-in">
      <p>
        <b>{machine.name}</b> wants to join. The command printed a fingerprint there. Is it this one?
      </p>
      <p class="fingerprint">{machine.fingerprint}</p>
      <div class="actions">
        <button type="button" class="btn go" disabled={busy} onClick={() => void act('approve')}>
          It is the same, let it in
        </button>
        <button type="button" class="btn" disabled={busy} onClick={() => void act('revoke')}>
          Turn it away
        </button>
      </div>
    </div>
  )
}

function Arrived(props: { machine: MachineInfo }) {
  const ctl = useCtl()
  const agent = useOffice((s) => agentsOf(s, props.machine.deviceId).find((a) => a.online))
  if (!agent)
    return (
      <>
        <p>
          <b>{props.machine.name}</b> is connected. {START_THERE}
        </p>
        <Listening>Waiting for the first one.</Listening>
      </>
    )
  const hello = () => {
    ctl.open(null)
    ctl.write({ kind: 'agent', id: agent.agentId }, { text: 'Hi! What are you working on?' })
  }
  return (
    <>
      <p>
        <b>{agent.name}</b> is here.
      </p>
      <button type="button" class="btn primary" onClick={hello}>
        Say hello
      </button>
    </>
  )
}
