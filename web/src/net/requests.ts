// Matches the hub's `result` frames to the requests this page sent over the socket.

export interface Outcome {
  ok: boolean
  /** The message or meeting the request created. */
  id?: string
  /** Set when it failed, in words the person can read. */
  error?: string
  /** The connection ended before the answer: the hub may or may not have done it. */
  unknown?: boolean
}

interface Open {
  resolve(o: Outcome): void
  timer: ReturnType<typeof setTimeout>
}

export const REQUEST_TIMEOUT_MS = 15_000

export class Requests {
  private readonly open = new Map<string, Open>()
  private seq = 0
  /** Two tabs never use the same ids. */
  private readonly tab = Math.random().toString(36).slice(2, 8)

  /** Sends with a fresh request id. `send` returns false when there is no connection. */
  run(send: (reqId: string) => boolean): { reqId: string; outcome: Promise<Outcome> } {
    const reqId = `ui-${this.tab}-${++this.seq}`
    const outcome = new Promise<Outcome>((resolve) => {
      const timer = setTimeout(
        () => this.settle(reqId, { ok: false, unknown: true, error: 'The office did not answer.' }),
        REQUEST_TIMEOUT_MS,
      )
      this.open.set(reqId, { resolve, timer })
      if (!send(reqId))
        this.settle(reqId, { ok: false, error: 'There is no connection to the office right now.' })
    })
    return { reqId, outcome }
  }

  settle(reqId: string, outcome: Outcome): void {
    const o = this.open.get(reqId)
    if (!o) return
    this.open.delete(reqId)
    clearTimeout(o.timer)
    o.resolve(outcome)
  }

  /** The connection is gone, so no answer will come for anything that is still open. */
  abandon(): void {
    for (const reqId of [...this.open.keys()])
      this.settle(reqId, {
        ok: false,
        unknown: true,
        error: 'The connection dropped before the office answered.',
      })
  }
}
