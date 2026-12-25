// Connects the simulated hub to the store: frames arrive at their own scripted times (so ?t=SECONDS starts
// anywhere in the story) and what the page sends is answered by the simulation. Every frame passes the same
// schema check as one from a real hub.

import { HubToUiFrameSchema, type UiToHubFrame, UiToHubFrameSchema } from '../../../src/shared/protocol'
import type { BootParams } from '../app/params'
import type { RestResult, Transport } from '../net/transport'
import { SimClock } from '../office/clock'
import type { Store } from '../state/store'
import { FIXTURE_EPOCH, FixtureHub, type TimedFrame } from './fixture'

/** How often the story moves on by itself, ms. The office asks in between, before each frame it draws. */
const STEP_MS = 100

export class FixtureFeed implements Transport {
  readonly mode = 'fixture' as const
  readonly clock: SimClock
  readonly hub: FixtureHub
  /** Frames the page sent (tests read this). */
  readonly sent: UiToHubFrame[] = []
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly store: Store,
    params: BootParams,
  ) {
    this.clock = new SimClock(params.t, FIXTURE_EPOCH, params.paused)
    this.hub = new FixtureHub(FIXTURE_EPOCH, params.fixture ?? 'story')
  }

  private apply(list: TimedFrame[]): void {
    for (const f of list) {
      const r = HubToUiFrameSchema.safeParse(f.frame)
      if (r.success) this.store.apply(r.data, f.t, this.hub.wall(f.t))
      else console.error('the simulated hub sent a frame that is not valid', f.frame.t, r.error.issues[0])
    }
  }

  /** Applies everything that happened up to scene time t. */
  pump(t: number): void {
    this.apply(this.hub.advance(t))
  }

  start(): void {
    this.store.setConn('fixture')
    this.pump(this.clock.now())
    this.timer = setInterval(() => this.pump(this.clock.now()), STEP_MS)
  }

  stop(): void {
    clearInterval(this.timer)
  }

  send(frame: UiToHubFrame): boolean {
    const parsed = UiToHubFrameSchema.safeParse(frame)
    if (!parsed.success) return false
    this.sent.push(parsed.data)
    // Like a real hub, it answers after the call that sent the frame has returned.
    const answer = this.hub.handle(parsed.data, this.clock.now())
    queueMicrotask(() => this.apply(answer))
    return true
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<RestResult<T>> {
    const t = this.clock.now()
    const res = this.hub.rest(method, path, body ?? null, t)
    this.pump(t)
    await new Promise((r) => setTimeout(r, 60))
    const ok = res.status < 400
    return {
      ok,
      status: res.status,
      data: ok ? (res.body as T) : null,
      ...(res.text !== undefined ? { text: res.text } : {}),
      error: (res.body as { error?: { code: string; message: string } } | null)?.error ?? null,
    }
  }
}
