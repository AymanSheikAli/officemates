// Who can open this page: signed-in browsers, links for another device, and codes that can still be used.

import { useState } from 'preact/hooks'
import { useCtl, useNow } from '../../app/context'
import type { LoginLink, OpenInvite, SignedIn } from '../../net/api'
import { CopyBox } from '../../ui/Copy'
import { ago, count, countdown } from '../../ui/format'
import { OnlyHere, onlyHere } from '../connect/OnlyHere'
import { useLoad } from './useLoad'

function Browser(props: { session: SignedIn; onSignOut(): void }) {
  const now = useNow(30_000)
  const { session } = props
  return (
    <li>
      <div>
        <b>{session.browser ?? 'Unknown browser'}</b>
        <span class="hint">
          {session.address ?? 'unknown address'}, signed in {ago(now - session.createdAt)}, last seen{' '}
          {ago(now - session.lastSeenAt)}
        </span>
      </div>
      {session.current ? (
        <span class="hint">This browser</span>
      ) : (
        <button type="button" class="btn small" onClick={props.onSignOut}>
          Sign out
        </button>
      )}
    </li>
  )
}

function Browsers() {
  const ctl = useCtl()
  const { data, error, reload } = useLoad(() => ctl.api.sessions())
  const others = data?.sessions.filter((s) => !s.current).length ?? 0
  const signOut = async (s: SignedIn) => {
    const r = await ctl.api.signOutSession(s.id)
    if (!r.ok) ctl.toast('error', r.error ?? 'That browser could not be signed out.')
    await reload()
  }
  const signOutOthers = async () => {
    const r = await ctl.api.signOutOthers()
    if (!r.ok) ctl.toast('error', r.error ?? 'The other browsers could not be signed out.')
    await reload()
  }
  return (
    <section class="card">
      <h2>Signed-in browsers</h2>
      <p class="help">Sign out every browser you do not know.</p>
      {error ? <p class="problem">{error}</p> : null}
      <ul class="lines">
        {data?.sessions.map((s) => (
          <Browser key={s.id} session={s} onSignOut={() => void signOut(s)} />
        ))}
      </ul>
      <div class="actions">
        {others > 0 ? (
          <button type="button" class="btn small" onClick={() => void signOutOthers()}>
            Sign out {others === 1 ? 'the other browser' : `the ${others} others`}
          </button>
        ) : null}
        <button type="button" class="btn small" onClick={() => void ctl.session.signOut()}>
          Sign out here
        </button>
      </div>
    </section>
  )
}

function AnotherDevice() {
  const ctl = useCtl()
  const now = useNow()
  const [link, setLink] = useState<LoginLink | null>(null)
  const create = async () => {
    const r = await ctl.api.loginLink()
    if (r.ok && r.data) setLink(r.data)
    else ctl.toast('error', r.error ?? 'The link could not be made.')
  }
  const left = link ? link.expiresAt - now : 0
  return (
    <section class="card">
      <h2>Open the office on another device</h2>
      <p class="help">
        The link signs in one browser, once, within 10 minutes. Send it only to yourself: whoever opens it is
        you.
      </p>
      {link && left > 0 ? (
        <>
          {onlyHere(link.url) ? <OnlyHere /> : null}
          <CopyBox text={link.url} label="Sign-in link" primary={!onlyHere(link.url)} />
          <p class="help">Good for {countdown(left)}.</p>
        </>
      ) : (
        <button type="button" class="btn" onClick={() => void create()}>
          {link ? 'Make a new link' : 'Make a sign-in link'}
        </button>
      )}
    </section>
  )
}

function OpenCodes() {
  const ctl = useCtl()
  const now = useNow(10_000)
  const { data, error, reload } = useLoad(() => ctl.api.invites())
  const open = data?.invites.filter((i) => i.expiresAt > now) ?? []
  const cancel = async (i: OpenInvite) => {
    const r = await ctl.api.revokeInvite(i.id)
    if (!r.ok) ctl.toast('error', r.error ?? 'The code could not be cancelled.')
    await reload()
  }
  return (
    <section class="card">
      <h2>Codes that still work</h2>
      <p class="help">A computer can join with each of them once.</p>
      {error ? <p class="problem">{error}</p> : null}
      {data && open.length === 0 ? <p>{count(0, 'open code')}</p> : null}
      <ul class="lines">
        {open.map((i) => (
          <li key={i.id}>
            <div>
              <b>Made {ago(now - i.createdAt)}</b>
              <span class="hint">
                works for {countdown(i.expiresAt - now)} more
                {i.autoApprove ? ', and lets the computer in without asking you' : ''}
              </span>
            </div>
            <button type="button" class="btn small" onClick={() => void cancel(i)}>
              Cancel it
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function SignIn() {
  return (
    <>
      <Browsers />
      <AnotherDevice />
      <OpenCodes />
      <p class="help">
        To sign out everywhere and cancel all links and codes, run <code>officemates hub sign-out-all</code>{' '}
        on the computer the office runs on.
      </p>
    </>
  )
}
