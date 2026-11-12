// The app controller: one place that owns the store, the transport (live hub or fixture), the scene clock,
// the office scene and renderer, and the operator actions the panels call.

import type { Level, PolicyBundle, Target, UiToHubFrame } from '../../../src/shared/protocol'
import { FixtureFeed } from '../dev/feed'
import { FIXTURE_EPOCH, type Scenario } from '../dev/fixture'
import { Api, takeFragmentToken } from '../net/api'
import { LiveTransport } from '../net/live'
import type { Transport } from '../net/transport'
import { type Clock, LiveClock, SimClock } from '../office/clock'
import { OfficeRenderer } from '../office/renderer'
import { Scene } from '../office/scene'
import type { OfficeState } from '../state/reducer'
import { Store } from '../state/store'
import type { Source } from './observable'
import { Observable } from './observable'

export type Tab = 'feed' | 'machines' | 'approvals' | 'audit' | 'settings'
export type ThemePref = 'auto' | 'day' | 'night'

export type Modal =
  | null
  | { kind: 'invite' }
  | { kind: 'artifact'; name: string; version: number }
  | { kind: 'help' }

export interface UiState {
  auth: 'checking' | 'login' | 'in'
  loginError: string | null
  loginBusy: boolean
  tab: Tab
  meeting: string | null
  selected: string | null
  panelOpen: boolean
  theme: 'day' | 'night'
  themePref: ThemePref
  modal: Modal
  /** Mobile bottom sheet height. */
  sheet: 'peek' | 'half' | 'full'
  narrow: boolean
}

export interface BootParams {
  fixture: boolean
  /** Which simulated hub ?fixture= plays: 1 is the office story, crowd a busy hub. */
  scenario: Scenario
  t: number
  paused: boolean
  theme: 'day' | 'night' | null
  panel: boolean
}

export function readParams(search: string): BootParams {
  const q = new URLSearchParams(search)
  const t = Number.parseFloat(q.get('t') ?? '')
  const th = q.get('theme')
  const fx = q.get('fixture')
  return {
    fixture: fx === '1' || fx === 'crowd',
    scenario: fx === 'crowd' ? 'crowd' : 'story',
    t: Number.isFinite(t) && t >= 0 ? t : 0,
    paused: q.get('paused') === '1',
    theme: th === 'day' || th === 'night' ? th : null,
    panel: q.get('panel') !== '0',
  }
}

const PREF_KEY = 'officemates.theme'

function loadPref(): ThemePref {
  try {
    const v = localStorage.getItem(PREF_KEY)
    return v === 'day' || v === 'night' ? v : 'auto'
  } catch {
    return 'auto'
  }
}

function systemTheme(): 'day' | 'night' {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
    ? 'night'
    : 'day'
}

export class Controller {
  readonly store = new Store()
  readonly ui: Observable<UiState>
  readonly clock: Clock
  readonly transport: Transport
  readonly api: Api
  readonly scene: Scene
  readonly params: BootParams
  readonly feed: FixtureFeed | null
  renderer: OfficeRenderer | null = null
  private started = false

  constructor(params: BootParams) {
    this.params = params
    const pref = loadPref()
    const theme = params.theme ?? (pref === 'auto' ? systemTheme() : pref)
    this.ui = new Observable<UiState>({
      auth: params.fixture ? 'in' : 'checking',
      loginError: null,
      loginBusy: false,
      tab: 'feed',
      meeting: null,
      selected: null,
      panelOpen: params.panel,
      theme,
      themePref: params.theme ?? pref,
      modal: null,
      sheet: 'peek',
      narrow: typeof innerWidth === 'number' ? innerWidth < 760 : false,
    })
    if (params.fixture) {
      const clock = new SimClock(params.t, FIXTURE_EPOCH, params.paused)
      this.clock = clock
      this.feed = new FixtureFeed(this.store, clock, params.scenario)
      this.transport = this.feed
    } else {
      this.clock = new LiveClock()
      this.feed = null
      this.transport = new LiveTransport({
        store: this.store,
        clock: this.clock,
        onUnauthorized: () => this.toLogin(),
      })
    }
    this.api = new Api(this.transport)
    this.scene = new Scene((t) => this.clock.wall(t))
    this.store.subscribe((state, ev) => this.scene.onEvent(state, ev, this.clock.now()))
    if (typeof matchMedia === 'function') {
      matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
        if (this.ui.get().themePref === 'auto' && !this.params.theme) this.applyTheme(systemTheme())
      })
    }
  }

  readonly state: Source<OfficeState> = {
    get: () => this.store.get(),
    subscribe: (fn) => this.store.subscribe(() => fn()),
  }

  // ---------- lifecycle ----------

  async boot(): Promise<void> {
    if (this.params.fixture) {
      this.startTransport()
      return
    }
    const token = takeFragmentToken()
    if (token) {
      await this.login(token)
      return
    }
    const s = await this.api.session()
    if (s.ok && s.data?.authenticated) {
      this.ui.set({ auth: 'in' })
      this.startTransport()
    } else this.ui.set({ auth: 'login', loginError: s.ok || s.status === 0 ? null : s.error })
  }

  async login(token: string): Promise<boolean> {
    this.ui.set({ loginBusy: true, loginError: null })
    const r = await this.api.login(token.trim())
    if (!r.ok) {
      this.ui.set({
        auth: 'login',
        loginBusy: false,
        loginError:
          r.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : r.status === 401
              ? 'That token is not valid for this hub.'
              : (r.error ?? 'Could not sign in.'),
      })
      return false
    }
    this.ui.set({ auth: 'in', loginBusy: false })
    this.startTransport()
    return true
  }

  async logout(): Promise<void> {
    await this.api.logout()
    this.transport.stop()
    this.started = false
    this.store.reset()
    this.ui.set({ auth: 'login', selected: null, meeting: null })
  }

  private toLogin(): void {
    this.transport.stop()
    this.started = false
    this.ui.set({ auth: 'login', loginError: 'Your session ended. Sign in again.' })
  }

  private startTransport(): void {
    if (this.started) return
    this.started = true
    this.transport.start()
  }

  attachRenderer(canvas: HTMLCanvasElement, cardHost: HTMLElement): OfficeRenderer {
    const r = new OfficeRenderer({
      canvas,
      cardHost,
      scene: this.scene,
      clock: this.clock,
      actions: {
        decide: (id, d) => this.decide(id, d),
        review: () => this.reviewApprovals(),
        select: (id) => this.select(id),
        openMeeting: (id) => this.openMeeting(id),
      },
      ...(this.feed ? { beforeFrame: (t: number) => this.feed?.pump(t) } : {}),
      machine: (id) => this.store.get().machines.get(id),
      vendorLabel: (v) => v,
    })
    r.setTheme(this.ui.get().theme, false)
    this.renderer = r
    r.start()
    return r
  }

  // ---------- operator actions ----------

  private sendOrToast(frame: UiToHubFrame): boolean {
    const ok = this.transport.send(frame)
    if (!ok)
      this.store.toast('error', 'Not connected to the hub. Trying again…', this.clock.wall(this.clock.now()))
    return ok
  }

  decide(approvalId: string, decision: 'allow' | 'deny'): boolean {
    return this.sendOrToast({ t: 'approval.decide', approvalId, decision })
  }

  say(to: Target, text: string): boolean {
    const clean = text.trim()
    if (!clean) return false
    return this.sendOrToast({ t: 'operator.say', to, text: clean.slice(0, 16_384) })
  }

  endMeeting(meetingId: string): boolean {
    return this.sendOrToast({ t: 'meeting.end', meetingId })
  }

  resumeMeeting(meetingId: string): boolean {
    return this.sendOrToast({ t: 'meeting.resume', meetingId })
  }

  control(action: 'pause' | 'resume'): boolean {
    return this.sendOrToast({ t: 'control', action })
  }

  setPolicy(patch: Partial<Omit<PolicyBundle, 'agents' | 'paused'>>): boolean {
    return this.sendOrToast({ t: 'policy.set', patch })
  }

  setLevel(agentId: string, level: Level): boolean {
    return this.sendOrToast({ t: 'agent.level', agentId, level })
  }

  // ---------- ui ----------

  select(agentId: string | null): void {
    this.scene.selected = agentId
    this.ui.set({ selected: agentId })
  }

  openMeeting(meetingId: string | null): void {
    this.ui.set({
      meeting: meetingId,
      tab: 'feed',
      panelOpen: true,
      sheet: this.ui.get().narrow ? 'half' : this.ui.get().sheet,
    })
  }

  setTab(tab: Tab): void {
    this.ui.set({ tab, panelOpen: true })
  }

  /** The approval card's Review link: every pending request in full, with its reasons. */
  reviewApprovals(): void {
    this.ui.set({
      tab: 'approvals',
      meeting: null,
      panelOpen: true,
      sheet: this.ui.get().narrow ? 'half' : this.ui.get().sheet,
    })
  }

  applyTheme(theme: 'day' | 'night'): void {
    this.ui.set({ theme })
    this.renderer?.setTheme(theme)
    document.documentElement.dataset.theme = theme
  }

  setThemePref(pref: ThemePref): void {
    try {
      if (pref === 'auto') localStorage.removeItem(PREF_KEY)
      else localStorage.setItem(PREF_KEY, pref)
    } catch {
      // storage can be unavailable (private mode); the choice still applies to this tab
    }
    this.ui.set({ themePref: pref })
    this.applyTheme(pref === 'auto' ? systemTheme() : pref)
  }

  toast(level: 'info' | 'warn' | 'error', text: string): void {
    this.store.toast(level, text, this.clock.wall(this.clock.now()))
  }
}
