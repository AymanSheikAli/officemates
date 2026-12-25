// Calls several agents into a meeting.

import { useState } from 'preact/hooks'
import { LIMITS } from '../../../src/shared/limits'
import { useCtl, useOffice } from '../app/context'
import { isPresent, sortedAgents } from '../state/selectors'
import { Avatar } from '../ui/Avatar'
import { Dialog } from '../ui/Dialog'

export function MeetingDialog(props: { invite: readonly string[]; onClose(): void }) {
  const ctl = useCtl()
  const agents = useOffice((s) => sortedAgents(s).filter((a) => isPresent(s, a)))
  const machines = useOffice((s) => s.machines)
  const brakes = useOffice((s) => s.policy?.meeting)
  const [topic, setTopic] = useState('')
  const [agenda, setAgenda] = useState('')
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(props.invite))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const invited = agents.filter((a) => picked.has(a.agentId))
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked)
    if (on) next.add(id)
    else next.delete(id)
    setPicked(next)
  }
  const start = async () => {
    setBusy(true)
    const r = await ctl.startMeeting(
      topic.trim(),
      agenda.trim(),
      invited.map((a) => a.agentId),
    )
    setBusy(false)
    if (!r.ok) return setError(r.error ?? 'The meeting could not be started.')
    props.onClose()
    if (r.id) ctl.openChat({ kind: 'meeting', id: r.id })
  }
  return (
    <Dialog title="Start a meeting" onClose={props.onClose}>
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault()
          void start()
        }}
      >
        <label class="field">
          <span>What is it about?</span>
          <input
            class="input"
            value={topic}
            maxLength={LIMITS.TOPIC_MAX}
            placeholder="Which database do we use for the new shop?"
            onInput={(e) => setTopic(e.currentTarget.value)}
          />
        </label>
        <label class="field">
          <span>
            What should come out of it? <i>optional</i>
          </span>
          <textarea
            class="input"
            rows={3}
            value={agenda}
            maxLength={LIMITS.AGENDA_MAX}
            onInput={(e) => setAgenda(e.currentTarget.value)}
          />
        </label>
        <fieldset class="field">
          <legend>Who should be there?</legend>
          {agents.length === 0 ? <p class="help">Nobody is online right now.</p> : null}
          <ul class="pick">
            {agents.map((a) => (
              <li key={a.agentId}>
                <label class={picked.has(a.agentId) ? 'on' : ''}>
                  <input
                    type="checkbox"
                    checked={picked.has(a.agentId)}
                    onChange={(e) => toggle(a.agentId, e.currentTarget.checked)}
                  />
                  <Avatar agentId={a.agentId} size="s" />
                  <b>{a.name}</b>
                  <span class="hint">{machines.get(a.deviceId)?.name}</span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        {error ? (
          <p class="problem" role="alert">
            {error}
          </p>
        ) : null}
        {brakes ? (
          <p class="help">
            It ends by itself after {brakes.maxTurns} turns or {brakes.maxMinutes} minutes at the latest. You
            can join in or end it at any time.
          </p>
        ) : null}
        <button
          type="submit"
          class="btn primary"
          disabled={
            busy || !topic.trim() || invited.length === 0 || invited.length > LIMITS.MEETING_INVITE_MAX
          }
        >
          Start the meeting
        </button>
      </form>
    </Dialog>
  )
}
