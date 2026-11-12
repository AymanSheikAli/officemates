// Connects the simulated fixture hub to the store on the scene clock: frames are pumped at their own
// scripted times (so ?t=SECONDS fast-forwards exactly) and operator frames and REST calls are answered by
// the simulation. Every frame passes the same schema check as live frames.

import { HubToUiFrameSchema, type UiToHubFrame, UiToHubFrameSchema } from '../../../src/shared/protocol'
import type { RestResult, Transport } from '../net/transport'
import type { SimClock } from '../office/clock'
import type { Store } from '../state/store'
import { FixtureHub, type Scenario, type TimedFrame } from './fixture'

export class FixtureFeed implements Transport {
  readonly mode = 'fixture' as const
  readonly hub: FixtureHub
  /** Operator frames sent (tests read this). */
  readonly sent: UiToHubFrame[] = []
  private invalid = 0

  constructor(
    private readonly store: Store,
    readonly clock: SimClock,
    scenario: Scenario = 'story',
  ) {
    this.hub = new FixtureHub(undefined, scenario)
  }

  private apply(list: TimedFrame[]): void {
    for (const f of list) {
      const r = HubToUiFrameSchema.safeParse(f.frame)
      if (!r.success) {
        this.invalid++
        if (this.invalid < 5) console.error('fixture frame failed validation', f.frame.t, r.error.issues[0])
        continue
      }
      this.store.apply(r.data, f.t, this.hub.wall(f.t))
    }
  }

  /** Applies everything scheduled up to scene time t. */
  pump(t: number): void {
    this.apply(this.hub.advance(t))
  }

  start(): void {
    this.store.setConn('fixture')
    this.pump(this.clock.now())
  }

  stop(): void {}

  send(frame: UiToHubFrame): boolean {
    const parsed = UiToHubFrameSchema.safeParse(frame)
    if (!parsed.success) return false
    this.sent.push(parsed.data)
    const t = this.clock.now()
    this.apply(this.hub.handle(parsed.data, t))
    return true
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<RestResult<T>> {
    const t = this.clock.now()
    const res = this.hub.rest(method, path, body ?? null, t)
    this.pump(t)
    await new Promise((r) => setTimeout(r, 60))
    const err = (res.body as { error?: { code: string; message: string } } | null)?.error ?? null
    return {
      ok: res.status < 400,
      status: res.status,
      data: res.status < 400 ? (res.body as T) : null,
      ...(res.text !== undefined ? { text: res.text } : {}),
      error: err,
    }
  }
}
