// One place that owns the state, the connection to the hub, the office scene, and everything the person
// can do. The views read from it and call it; they never talk to the hub themselves.

import { type Level, type PolicyBundle, TEAM_ROOM_ID, type UiToHubFrame } from '../../../src/shared/protocol'
import { Outbox, type Outgoing } from '../chat/outbox'
import { type ChatView, chatKey, isTeamMessage, messagesOf } from '../chat/views'
import { Api } from '../net/api'
import { LiveTransport } from '../net/live'
import { type Outcome, Requests } from '../net/requests'
import type { Transport } from '../net/transport'
import { type Clock, LiveClock } from '../office/clock'
import { OfficeRenderer, type RendererOptions } from '../office/renderer'
import { Scene } from '../office/scene'
import { Reads } from '../state/reads'
import type { OfficeState, ToastLevel } from '../state/reducer'
import { hasMore } from '../state/selectors'
import { Store } from '../state/store'
import { CoverHistory } from './cover'
import { Drafts } from './drafts'
import { PageLayout } from './layout'
import { ApprovalNews } from './news'
import { Observable, type Source } from './observable'
import type { BootParams } from './params'
import { type Page, Router } from './router'
import { Session } from './session'
import { ThemeSetting } from './theme'

/** What lies over the page. */
export type Dialog =
  | { kind: 'connect'; way: 'computer' | 'app' | null }
  | { kind: 'agent'; id: string }
  | { kind: 'meeting'; invite: readonly string[] }
  | { kind: 'file'; name: string; version: number }

/** Stands in for a hub in tests and screenshots. */
export interface Simulation extends Transport {
  readonly clock: Clock
  pump(t: number): void
  readonly sent: readonly UiToHubFrame[]
}

export class Controller {
  readonly store = new Store()
  readonly router = new Router()
  readonly layout = new PageLayout()
  readonly drafts = new Drafts()
  readonly news = new ApprovalNews()
  readonly reads = new Reads()
  readonly theme: ThemeSetting
  readonly dialog = new Observable<{ open: Dialog | null }>({ open: null })
  /** Chats that load older messages right now, or could not. */
  readonly loading = new Observable<{ chat: string | null; failed: string | null }>({
    chat: null,
    failed: null,
  })
  readonly clock: Clock
  readonly transport: Transport
  readonly api: Api
  readonly session: Session
  readonly scene: Scene
  readonly outbox: Outbox
  renderer: OfficeRenderer | null = null
  private readonly requests = new Requests()

  constructor(params: BootParams, simulate?: (store: Store) => Simulation) {
    this.theme = new ThemeSetting(params.theme)
    this.simulation = simulate?.(this.store) ?? null
    this.clock = this.simulation?.clock ?? new LiveClock()
    this.transport =
      this.simulation ??
      new LiveTransport({
        store: this.store,
        clock: this.clock,
        onUnauthorized: () => this.session.expired(),
      })
    this.api = new Api(this.transport)
    this.session = new Session(this.api, {
      onIn: () => this.transport.start(),
      onOut: () => this.close(),
      onUnusedLink: () =>
        this.toast('info', 'You are already signed in here, so the sign-in link was not used.'),
    })
    this.scene = new Scene((t) => this.clock.wall(t))
    this.outbox = new Outbox(
      (d) =>
        this.request((reqId) => ({
          t: 'operator.say',
          reqId,
          text: d.text,
          ...(d.view.kind === 'meeting'
            ? { to: { kind: 'room', roomId: d.view.id } }
            : { to: { kind: 'room', roomId: TEAM_ROOM_ID }, recipients: [...d.recipients] }),
          ...(d.replyTo ? { replyTo: d.replyTo } : {}),
        })),
      () => this.now(),
    )
    new CoverHistory(this.layout)
    this.follow()
  }

  readonly simulation: Simulation | null

  readonly state: Source<OfficeState> = {
    get: () => this.store.get(),
    subscribe: (fn) => this.store.subscribe(() => fn()),
  }

  /** Keeps the parts that depend on each other in step. */
  private follow(): void {
    this.store.subscribe((state, ev) => {
      this.scene.onEvent(state, ev, this.clock.now())
      this.news.follow(state)
      if (ev?.frame.t === 'result') {
        const { ok, id, error } = ev.frame
        this.requests.settle(ev.frame.reqId, {
          ok,
          ...(id === undefined ? {} : { id }),
          ...(error === undefined ? {} : { error }),
        })
      }
      if (ev?.frame.t === 'message' && ev.frame.message.from.kind === 'operator')
        this.outbox.confirm(ev.frame.message.text)
      if (ev?.frame.t === 'snapshot') {
        this.reads.open(ev.frame.hub.id, state.messages)
        this.outbox.reconcile((o) => this.arrived(o))
      }
      if (this.store.conn !== 'live' && this.store.conn !== 'fixture') this.requests.abandon()
    })
    const select = () => {
      const { page } = this.router.get()
      this.scene.selected = page.kind === 'chat' && page.view.kind === 'agent' ? page.view.id : null
    }
    select()
    this.router.subscribe(select)
    const calm = matchMedia('(prefers-reduced-motion: reduce)')
    const still = () => this.scene.setStill(calm.matches, this.clock.now())
    still()
    calm.addEventListener('change', still)
    this.theme.subscribe(() => this.renderer?.setTheme(this.theme.get().theme))
  }

  start(): void {
    if (this.simulation) this.session.enter()
    else void this.session.start()
  }

  private close(): void {
    this.transport.stop()
    this.store.reset()
    this.drafts.clear()
    this.dialog.set({ open: null })
  }

  /** Wall-clock ms; the simulated hub has its own. */
  now(): number {
    return this.clock.wall(this.clock.now())
  }

  // ---------- the office ----------

  attachOffice(canvas: HTMLCanvasElement, describe: RendererOptions['describe']): () => void {
    const r = new OfficeRenderer({
      canvas,
      scene: this.scene,
      clock: this.clock,
      describe,
      actions: {
        select: (id) => {
          if (id) this.openChat({ kind: 'agent', id })
        },
        openMeeting: (id) => this.openChat({ kind: 'meeting', id }),
      },
      ...(this.simulation ? { beforeFrame: (t: number) => this.simulation?.pump(t) } : {}),
    })
    r.setTheme(this.theme.get().theme, false)
    r.start()
    this.renderer = r
    return () => {
      r.destroy()
      this.renderer = null
    }
  }

  /** Points at an agent in the office, for lists that mention it. */
  point(agentId: string | null): void {
    this.scene.hovered = agentId
  }

  // ---------- pages ----------

  show(page: Page): void {
    this.router.go(page)
    this.layout.showChat()
  }

  openChat(view: ChatView): void {
    this.show({ kind: 'chat', view })
  }

  /** Opens a chat with something already chosen, and puts the cursor there. */
  write(view: ChatView, draft: Parameters<Drafts['update']>[1] = {}): void {
    this.drafts.update(view, draft)
    this.openChat(view)
    this.drafts.focus()
  }

  open(dialog: Dialog | null): void {
    this.dialog.set({ open: dialog })
  }

  async loadOlder(view: ChatView): Promise<void> {
    const key = chatKey(view)
    const s = this.store.get()
    if (this.loading.get().chat === key || !hasMore(s, view)) return
    const before = messagesOf(s.older.get(key)?.messages ?? [], s.messages, view)[0]?.id
    this.loading.set({ chat: key, failed: null })
    const r = await this.api.messages(view, before)
    if (r.ok && r.data) this.store.addOlder(view, before, r.data)
    this.loading.set({ chat: null, failed: r.ok ? null : key })
  }

  // ---------- requests to the hub ----------

  /** Sends a request over the socket and waits for what the hub says about it. */
  private request(frame: (reqId: string) => UiToHubFrame): Promise<Outcome> {
    return this.requests.run((reqId) => this.transport.send(frame(reqId))).outcome
  }

  startMeeting(topic: string, agenda: string, invite: readonly string[]): Promise<Outcome> {
    return this.request((reqId) => ({
      t: 'meeting.start',
      reqId,
      topic,
      invite: [...invite],
      ...(agenda ? { agenda } : {}),
    }))
  }

  renameAgent(agentId: string, name: string): Promise<Outcome> {
    return this.request((reqId) => ({ t: 'agent.rename', reqId, agentId, name }))
  }

  forgetAgent(agentId: string): Promise<Outcome> {
    return this.request((reqId) => ({ t: 'agent.forget', reqId, agentId }))
  }

  /** For changes that show up as an update; the hub reports a refusal as a notice. */
  private tell(frame: UiToHubFrame): boolean {
    const sent = this.transport.send(frame)
    if (!sent) this.toast('error', 'There is no connection to the office right now. Try again in a moment.')
    return sent
  }

  decide(approvalId: string, decision: 'allow' | 'deny'): boolean {
    return this.tell({ t: 'approval.decide', approvalId, decision })
  }

  endMeeting(meetingId: string): boolean {
    return this.tell({ t: 'meeting.end', meetingId })
  }

  resumeMeeting(meetingId: string): boolean {
    return this.tell({ t: 'meeting.resume', meetingId })
  }

  pause(paused: boolean): boolean {
    return this.tell({ t: 'control', action: paused ? 'pause' : 'resume' })
  }

  setPolicy(patch: Partial<Omit<PolicyBundle, 'agents' | 'paused'>>): boolean {
    return this.tell({ t: 'policy.set', patch })
  }

  setLevel(agentId: string, level: Level): boolean {
    return this.tell({ t: 'agent.level', agentId, level })
  }

  /** The hub has it after all: the connection dropped between sending it and the answer. */
  private arrived(o: Outgoing): boolean {
    return this.store
      .get()
      .messages.some(
        (m) =>
          m.from.kind === 'operator' &&
          m.text === o.text &&
          m.ts > o.at - 60_000 &&
          (o.view.kind === 'meeting' ? m.to.kind === 'room' && m.to.roomId === o.view.id : isTeamMessage(m)),
      )
  }

  toast(level: ToastLevel, text: string): void {
    this.store.toast(level, text, this.now())
  }
}
