// Signing in and out of the hub.

import { type Api, takeFragmentToken, tokenFromInput } from '../net/api'
import { Observable } from './observable'

export interface SessionState {
  status: 'checking' | 'out' | 'in'
  error: string | null
  busy: boolean
  /** A sign-in token from the address, used only when the person clicks to sign in with it. */
  link: string | null
}

export interface SessionHooks {
  onIn(): void
  onOut(): void
  /** The browser was signed in already, so the link it was opened with is still good. */
  onUnusedLink(): void
}

export class Session extends Observable<SessionState> {
  constructor(
    private readonly api: Api,
    private readonly hooks: SessionHooks,
  ) {
    super({ status: 'checking', error: null, busy: false, link: null })
  }

  /**
   * The link leaves the address at once and is never spent without a click: a page that sends this browser
   * to /login#t=... must not use up the person's sign-in attempts, or a link it got hold of.
   */
  async start(): Promise<void> {
    const link = takeFragmentToken()
    const r = await this.api.session()
    if (r.ok && r.data?.authenticated) {
      this.enter()
      if (link) this.hooks.onUnusedLink()
      return
    }
    this.set({ status: 'out', link, error: r.ok || r.status === 0 ? null : r.error })
  }

  /** The simulated hub needs no sign-in. */
  enter(): void {
    this.set({ status: 'in', busy: false, error: null, link: null })
    this.hooks.onIn()
  }

  /** With a sign-in link, or the token from one. */
  async signIn(input: string): Promise<void> {
    const token = tokenFromInput(input)
    if (!token) return
    this.set({ busy: true, error: null })
    const r = await this.api.login(token)
    if (r.ok) return this.enter()
    const error = r.status === 429 ? 'Too many attempts. Wait a minute and try again.' : r.error
    this.set({ status: 'out', busy: false, link: null, error })
  }

  async signOut(): Promise<void> {
    await this.api.logout()
    this.hooks.onOut()
    this.set({ status: 'out', error: null })
  }

  /** Signed out from somewhere else, or the session ran out. */
  expired(): void {
    this.hooks.onOut()
    this.set({ status: 'out', error: 'You were signed out. Sign in again with a new link.' })
  }
}
