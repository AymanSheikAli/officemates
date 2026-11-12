import { useState } from 'preact/hooks'
import { useCtl, useUi } from '../app/context'

export function Login() {
  const ctl = useCtl()
  const error = useUi((u) => u.loginError)
  const busy = useUi((u) => u.loginBusy)
  const [token, setToken] = useState('')
  return (
    <main class="login">
      <form
        class="card glass"
        onSubmit={(e) => {
          e.preventDefault()
          if (token.trim()) void ctl.login(token)
        }}
      >
        <div class="brand">
          <div class="mark" aria-hidden="true" />
          <h1>officemates</h1>
        </div>
        <h2>Sign in to your hub</h2>
        <p>
          Open the link the hub printed when it started (it signs you in by itself), or paste the admin token.
          Lost it? Run <code>officemates hub token --rotate</code>.
        </p>
        <div class="field">
          <label for="token">Admin token</label>
          <input
            id="token"
            class="input"
            type="password"
            autocomplete="current-password"
            spellcheck={false}
            value={token}
            onInput={(e) => setToken((e.target as HTMLInputElement).value)}
          />
        </div>
        <button type="submit" class="btn primary" style={{ width: '100%' }} disabled={busy || !token.trim()}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {error ? (
          <div class="err" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </main>
  )
}
