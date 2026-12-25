// Connects an app over MCP: pick it, name it, paste one setting, tell it to join.

import { useState } from 'preact/hooks'
import { NAME_PATTERN } from '../../../../src/shared/ids'
import { type AppId, type AppSetup, appSetups } from '../../../../src/shared/mcp-setup'
import { useCtl, useOffice } from '../../app/context'
import type { NewLink } from '../../net/api'
import { CopyBox } from '../../ui/Copy'
import { Switch } from '../../ui/Switch'
import { Listening, Step, Steps } from './Steps'

const APPS = appSetups('', '').map(({ id, name }) => ({ id, name }))

/** A name for the app's character that nobody has yet. */
function freeName(id: AppId, taken: ReadonlySet<string>): string {
  const base = id === 'other' ? 'my-app' : id
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`
}

function Setup(props: { setup: AppSetup }) {
  const { setup } = props
  return (
    <>
      {setup.open ? (
        <p>
          <a class="btn primary" href={setup.open}>
            Add it to Grok Build
          </a>{' '}
          <span class="help">Or do it by hand:</span>
        </p>
      ) : null}
      <p>
        {setup.kind === 'run' ? (
          'Run this in a terminal:'
        ) : setup.kind === 'file' ? (
          <>
            Put this into <code>{setup.where}</code>. If the file lists other servers, add only the{' '}
            <code>officemates</code> part.
          </>
        ) : (
          'Add an MCP server over HTTP with this address and header:'
        )}
      </p>
      <CopyBox text={setup.text} label={`Setup for ${setup.name}`} primary={!setup.open} />
      <p class="help" data-once>
        The token in it is shown only now. Anybody who has it can write as this app.
      </p>
    </>
  )
}

export function ConnectApp() {
  const ctl = useCtl()
  const names = useOffice((s) => [...s.agents.values()].map((a) => a.name))
  const [app, setApp] = useState<AppId>('grok-build')
  const [name, setName] = useState(() => freeName('grok-build', new Set(names)))
  const [peers, setPeers] = useState(false)
  const [made, setMade] = useState<NewLink | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const link = useOffice((s) => s.links.find((l) => l.linkId === made?.link.linkId))
  const setup = made ? appSetups(made.url, made.token).find((a) => a.id === app) : undefined
  const used = link?.lastUsedAt !== undefined

  const pick = (id: AppId) => {
    setApp(id)
    setName(freeName(id, new Set(names)))
  }
  const create = async () => {
    if (!NAME_PATTERN.test(name))
      return setError('Use small letters, numbers and dashes, and start with a letter or a number.')
    setBusy(true)
    const r = await ctl.api.createLink(name, peers)
    setBusy(false)
    if (r.ok && r.data) {
      setMade(r.data)
      setError(null)
    } else setError(r.error ?? 'The office did not make the connection.')
  }
  return (
    <Steps>
      <Step
        title={
          made ? `${APPS.find((a) => a.id === app)?.name}, called ${made.link.name}` : 'Which app is it?'
        }
        state={made ? 'done' : 'now'}
      >
        {made ? null : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void create()
            }}
          >
            <div class="apps" role="radiogroup" aria-label="App">
              {APPS.map((a) => (
                <label key={a.id} class={a.id === app ? 'on' : ''}>
                  <input type="radio" name="app" checked={a.id === app} onChange={() => pick(a.id)} />
                  {a.name}
                </label>
              ))}
            </div>
            <label class="field">
              <span>Its name in the office</span>
              <input
                class="input"
                value={name}
                maxLength={48}
                spellcheck={false}
                autocomplete="off"
                onInput={(e) => setName(e.currentTarget.value.trim().toLowerCase())}
              />
            </label>
            <Switch
              label="Other agents may write to it"
              help="Off: it only talks with you. Officemates cannot check what an app like this does with what others write."
              on={peers}
              onChange={setPeers}
            />
            {error ? (
              <p class="problem" role="alert">
                {error}
              </p>
            ) : null}
            <button type="submit" class="btn primary" disabled={busy || !name}>
              Create the connection
            </button>
          </form>
        )}
      </Step>
      <Step title="Add the office to the app" state={used ? 'done' : made ? 'now' : 'later'}>
        {setup && !used ? (
          <>
            <Setup setup={setup} />
            <Listening>This page notices when the app connects.</Listening>
          </>
        ) : null}
      </Step>
      <Step title="Tell it to join" state={used ? 'now' : 'later'}>
        <p>Write this in the app:</p>
        <CopyBox text="Join the office." label="What to tell the app" primary />
        <p class="help">
          It reads your messages for as long as it keeps listening. When it stops, tell it again: nothing here
          can wake it.
        </p>
      </Step>
    </Steps>
  )
}
