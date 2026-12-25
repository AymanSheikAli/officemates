// Before anybody is signed in: one way in, a link that works once.

import { useState } from 'preact/hooks'
import { useCtl } from '../app/context'
import { useSelect } from '../app/observable'

export function SignInPage() {
  const ctl = useCtl()
  const { error, busy, link } = useSelect(ctl.session, (s) => s)
  const [text, setText] = useState('')
  return (
    <main class="sign-in">
      <form
        class="card"
        onSubmit={(e) => {
          e.preventDefault()
          void ctl.session.signIn(link ?? text)
        }}
      >
        <img src="./favicon.svg" alt="" width="56" height="56" />
        <h1>Welcome to the office</h1>
        {link ? (
          <p>This link signs in one browser, and works once.</p>
        ) : (
          <>
            <p>
              You need a sign-in link. On the computer the office runs on, type <code>officemates</code> and
              it opens by itself.
            </p>
            <label class="field">
              <span>Or paste a sign-in link</span>
              <input
                class="input"
                type="password"
                autocomplete="off"
                spellcheck={false}
                value={text}
                onInput={(e) => setText(e.currentTarget.value)}
              />
            </label>
          </>
        )}
        {error ? (
          <p class="problem" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" class="btn primary" disabled={busy || (!link && !text.trim())}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  )
}
