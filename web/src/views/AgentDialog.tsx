// Everything about one agent, and what the person can change about it.

import { useEffect, useState } from 'preact/hooks'
import { NAME_PATTERN } from '../../../src/shared/ids'
import { type AgentInfo, LEVEL_RANK, type LinkInfo, type Vendor } from '../../../src/shared/protocol'
import { useConnected, useCtl, useNames, useNow, useOffice } from '../app/context'
import { describeAgent } from '../chat/activity'
import { tagName } from '../chat/mentions'
import { levelOf, pendingApprovalFor } from '../state/selectors'
import { Avatar } from '../ui/Avatar'
import { Dialog } from '../ui/Dialog'
import { ago } from '../ui/format'
import { Choice, Switch } from '../ui/Switch'
import { LEVELS, levelName } from './levels'

const VENDORS: Record<Vendor, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  cursor: 'Grok Build (Cursor)',
  other: 'Another app',
}

function Rename(props: { agent: AgentInfo }) {
  const ctl = useCtl()
  const { agent } = props
  const names = useNames()
  const [name, setName] = useState(agent.name)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const save = async () => {
    if (!NAME_PATTERN.test(name))
      return setError('Use small letters, numbers and dashes, and start with a letter or a number.')
    setBusy(true)
    const r = await ctl.renameAgent(agent.agentId, name)
    setBusy(false)
    setError(r.ok ? null : (r.error ?? 'The name could not be changed.'))
  }
  return (
    <form
      class="rename"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <label class="field">
        <span>Name</span>
        <input
          class="input"
          value={name}
          maxLength={48}
          spellcheck={false}
          autocomplete="off"
          onInput={(e) => setName(e.currentTarget.value.trim().toLowerCase())}
        />
      </label>
      <button type="submit" class="btn" disabled={busy || name === agent.name || !name}>
        Save
      </button>
      {error ? (
        <p class="problem" role="alert">
          {error}
        </p>
      ) : (
        <p class="help">You tag it with @{tagName(agent, names)}.</p>
      )}
    </form>
  )
}

function Facts(props: { agent: AgentInfo }) {
  const { agent } = props
  const now = useNow(30_000)
  const machine = useOffice((s) => s.machines.get(agent.deviceId))
  const needs = useOffice((s) => pendingApprovalFor(s, agent.agentId) !== undefined)
  const rows: [string, preact.ComponentChildren][] = [
    [
      'Right now',
      agent.online ? describeAgent(agent, needs) : `Offline, last seen ${ago(now - agent.lastSeenAt)}`,
    ],
    ['Runs on', machine?.name ?? 'a computer that is gone'],
    ['App', `${VENDORS[agent.vendor]}${agent.model ? `, ${agent.model}` : ''}`],
    ['Role', agent.role],
    ['Folder', agent.cwd ? <code>{agent.cwd}</code> : undefined],
    ['Kind', agent.mode === 'resident' ? 'Runs in the background, always there' : undefined],
  ]
  return (
    <dl class="facts">
      {rows.map(([name, value]) =>
        value ? (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ) : null,
      )}
    </dl>
  )
}

function LevelChoice(props: { agent: AgentInfo }) {
  const ctl = useCtl()
  const { agent } = props
  const level = useOffice((s) => levelOf(s, agent.agentId)) ?? agent.level
  const machine = useOffice((s) => s.machines.get(agent.deviceId))
  const most = machine?.localPolicy?.maxLevel
  const capped = most !== undefined && LEVEL_RANK[level] > LEVEL_RANK[most]
  return (
    <>
      <Choice
        legend="When another agent asks it for something"
        value={level}
        disabled={!useConnected()}
        options={LEVELS}
        onChange={(l) => ctl.setLevel(agent.agentId, l)}
      />
      {capped && machine ? (
        <p class="help">
          {machine.name} allows “{levelName(most)}” at most, so that is what counts.
        </p>
      ) : null}
    </>
  )
}

export function LinkSettings(props: { link: LinkInfo; onGone(): void }) {
  const ctl = useCtl()
  const { link } = props
  const change = async (on: boolean) => {
    const r = await ctl.api.setLink(link.linkId, on)
    if (!r.ok) ctl.toast('error', r.error ?? 'That could not be changed.')
  }
  const cut = async () => {
    const r = await ctl.api.revokeLink(link.linkId)
    if (r.ok) props.onGone()
    else ctl.toast('error', r.error ?? 'The connection could not be removed.')
  }
  return (
    <>
      <Switch
        label="Other agents may write to it"
        help="Officemates cannot check what an app like this does with what others write."
        on={link.peerTalk}
        disabled={!useConnected()}
        onChange={(on) => void change(on)}
      />
      <Confirm label="Disconnect it" sure="Yes, disconnect it" onConfirm={() => void cut()}>
        Its token stops working at once.
      </Confirm>
    </>
  )
}

/** A button that asks once more before it does something that is hard to undo. */
export function Confirm(props: {
  label: string
  sure: string
  children?: preact.ComponentChildren
  onConfirm(): void
}) {
  const [asked, setAsked] = useState(false)
  if (!asked)
    return (
      <button type="button" class="btn small danger" onClick={() => setAsked(true)}>
        {props.label}
      </button>
    )
  return (
    <div class="confirm">
      {props.children ? <span>{props.children}</span> : null}
      <button type="button" class="btn small stop" onClick={props.onConfirm}>
        {props.sure}
      </button>
      <button type="button" class="btn small" onClick={() => setAsked(false)}>
        No
      </button>
    </div>
  )
}

export function AgentDialog(props: { id: string; onClose(): void }) {
  const ctl = useCtl()
  const agent = useOffice((s) => s.agents.get(props.id))
  const link = useOffice((s) => s.links.find((l) => l.agentId === props.id))
  // Without its dialog it would still count as open, and keep the notices away.
  useEffect(() => {
    if (!agent) props.onClose()
  }, [agent])
  if (!agent) return null
  const forget = async () => {
    const r = await ctl.forgetAgent(agent.agentId)
    if (!r.ok) return ctl.toast('error', r.error ?? 'It could not be removed.')
    props.onClose()
    ctl.router.replace({ kind: 'chat', view: { kind: 'team' } })
  }
  return (
    <Dialog title={agent.name} onClose={props.onClose}>
      <div class="agent-card">
        <Avatar agentId={agent.agentId} size="l" presence />
        <Facts agent={agent} />
      </div>
      <Rename key={agent.name} agent={agent} />
      {link ? (
        <LinkSettings link={link} onGone={props.onClose} />
      ) : (
        <>
          <LevelChoice agent={agent} />
          {agent.online ? null : (
            <Confirm label="Take it off the list" sure="Yes, take it off" onConfirm={() => void forget()}>
              It comes back when it is started again.
            </Confirm>
          )}
        </>
      )}
    </Dialog>
  )
}
