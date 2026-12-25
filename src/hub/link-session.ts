import { OfficematesError } from '../shared/errors'
import type { AgentStatus } from '../shared/protocol'
import type { HubCore } from './core'
import { type Mail, markHanded, unreadMail } from './db-links'
import { AmountWindow, TokenBucket } from './ratelimit'

/** A linked app counts as online this long after its last call. */
export const LINK_ONLINE_MS = 3 * 60_000
/** It shows as working this long after a call that gave it messages. */
export const LINK_WORKING_MS = 60_000
/** Calls one link may have open at once. */
export const LINK_CALLS_MAX = 16
/** Requests of one link: this many at once, and this many a second after that. */
const REQUEST_BURST = 60
const REQUESTS_PER_SECOND = 5
/** The office is told about a new state or note of a link at most this often. */
export const STATUS_EVERY_MS = 1000
/** Text of one link that is searched for secrets, in one call and per minute. It keeps the whole hub busy. */
const SCRUB_PER_CALL = 256 * 1024
const SCRUB_PER_MINUTE = 2 * 1024 * 1024

const tooFast = () => new OfficematesError('rate_limited', 'too many calls; try again in a few seconds')

/** One HTTP request of a linked app, from its arrival until the answer is written or the app is gone. */
export class LinkCall {
  private readonly ctl = new AbortController()
  /** Messages in the answer. */
  readonly taken = new Set<string>()
  /** The JSON-RPC ids of the requests in it, which a cancellation names. */
  requestIds: readonly unknown[] = []
  /** It only listens for changes of the tools, so nothing in it depends on what the link may do. */
  listening = false
  /** It may be the call the app has cancelled, so nobody may be looking at the answer. */
  doubtful = false
  /** Characters of it searched for secrets so far. */
  scrubbed = 0

  /**
   * `client`: what tells two windows of an app with the same token apart, as far as anything does.
   * `step`: when it came in, compared with the other calls and answers of the link.
   */
  constructor(
    readonly client: string,
    readonly step: number,
  ) {}

  /** Aborted when nobody will read the answer: the app went away or cancelled it, or the link was removed. */
  get signal(): AbortSignal {
    return this.ctl.signal
  }

  abort(): void {
    this.ctl.abort()
  }
}

/** What the hub knows about a linked app while it runs: open calls, messages on their way out, its state. */
export class LinkSession {
  /** Shown above the character while the app is online. */
  note: string | undefined
  /** The app closes its connection right after every answer, so that is no sign that it gave up. */
  hangsUp = false
  private readonly calls = new Set<LinkCall>()
  /** Calls that gave messages to the app, which has not called since, and the step of their answer. */
  private readonly answered = new Map<LinkCall, number>()
  /** Counts calls and answers, which tells what came first. */
  private step = 0
  /** Messages in the answer of an open or an answered call. */
  private readonly inHand = new Set<string>()
  /** Questions whose `ask` call still waits: that call takes the answer, not `inbox`. */
  private readonly awaited = new Set<string>()
  private readonly waiters = new Set<() => void>()
  private lastCallAt = Number.NEGATIVE_INFINITY
  private workingUntil = Number.NEGATIVE_INFINITY
  private readonly requests: TokenBucket
  private readonly scrubBudget = new AmountWindow(60_000, 1)
  private changedAt = Number.NEGATIVE_INFINITY
  private refreshLater: NodeJS.Timeout | undefined

  constructor(
    private readonly core: HubCore,
    readonly agentId: string,
  ) {
    this.requests = new TokenBucket(REQUEST_BURST, REQUESTS_PER_SECOND, core.now())
  }

  // ---------- calls ----------

  open(client: string): LinkCall {
    if (this.calls.size >= LINK_CALLS_MAX) {
      throw new OfficematesError('rate_limited', `at most ${LINK_CALLS_MAX} calls at once per connection`)
    }
    if (!this.requests.take(this.core.now())) throw tooFast()
    const call = new LinkCall(client, ++this.step)
    this.calls.add(call)
    this.lastCallAt = this.core.now()
    this.refresh()
    return call
  }

  /** The other requests of a batch count like requests of their own. */
  chargeBatch(more: number): void {
    if (!this.requests.take(this.core.now(), more)) throw tooFast()
  }

  /**
   * The call is over. `written`: the answer is on its way to the app. Returns whether there are messages in
   * it. They count as read when the app calls again (`settleAnswered`): until then the answer may still be
   * lost, however well it was written.
   */
  close(call: LinkCall, written: boolean): boolean {
    if (!this.calls.delete(call)) return false
    const answered = written && !call.signal.aborted && call.taken.size > 0
    call.abort()
    const now = this.core.now()
    this.lastCallAt = now
    if (this.core.closed) return false
    if (answered) {
      this.workingUntil = now + LINK_WORKING_MS
      this.answered.set(call, ++this.step)
      markHanded(this.core.db, this.agentId, [...call.taken], now)
    }
    this.refresh()
    if (!answered) this.release(call)
    else if (call.doubtful) this.lose(call)
    return answered
  }

  /**
   * The app calls again and nothing went wrong with its last answers: it has read what was in them. An answer
   * that was written when this call had already come in is not one of them. Without `by`, all of them are.
   */
  settleAnswered(by?: LinkCall): void {
    const read: string[] = []
    for (const [call, step] of this.answered) {
      if (by && step > by.step) continue
      this.answered.delete(call)
      read.push(...call.taken)
    }
    if (read.length === 0) return
    for (const id of read) this.inHand.delete(id)
    this.core.delivery.markRead(this.agentId, read, this.core.now())
  }

  /** The answer may not have reached the app, so the messages in it are offered again. */
  lose(call: LinkCall): void {
    if (this.answered.delete(call) && !this.core.closed) this.release(call)
  }

  private release(call: LinkCall): void {
    if (call.taken.size === 0) return
    for (const id of call.taken) this.inHand.delete(id)
    this.wake()
  }

  /**
   * The app gave up on a request. Apps on the 2025 protocol say so in a request of its own and may leave the
   * first one open, whose answer nobody would look at. Request ids are small numbers, so two windows of an
   * app use the same ones: when it is not clear whose call is meant, none is ended, and what they give out is
   * offered again.
   */
  cancel(requestId: unknown, client: string): void {
    const meant = [...this.calls, ...this.answered.keys()].filter(
      (call) => call.client === client && call.requestIds.includes(requestId),
    )
    for (const call of meant) {
      call.doubtful = true
      this.lose(call)
      if (meant.length === 1) call.abort()
    }
  }

  abortCalls(): void {
    for (const call of [...this.calls]) call.abort()
  }

  /** What the link may do has changed, so no call goes on with what it was allowed when it began. */
  abortToolCalls(): void {
    for (const call of [...this.calls]) if (!call.listening) call.abort()
  }

  /** Refuses more text than the hub can search for secrets without holding up the rest of the office. */
  chargeScrub(call: LinkCall, chars: number): void {
    call.scrubbed += chars
    if (call.scrubbed > SCRUB_PER_CALL) {
      throw new OfficematesError(
        'too_large',
        `one call may carry at most ${SCRUB_PER_CALL / 1024} KB of text`,
      )
    }
    const now = this.core.now()
    const retryAfterMs = this.scrubBudget.retryAfter(this.agentId, chars, SCRUB_PER_MINUTE, now)
    if (retryAfterMs > 0) {
      throw new OfficematesError('rate_limited', 'you sent too much text in the last minute', {
        retryAfterMs,
      })
    }
    this.scrubBudget.add(this.agentId, chars, now)
  }

  // ---------- messages ----------

  /** Unread messages that are not in the answer of another call. None while the office is paused. */
  unread(limit: number): Mail[] {
    if (this.core.policy.paused) return []
    return unreadMail(this.core.db, this.agentId, limit + this.inHand.size)
      .filter((m) => !this.inHand.has(m.envelope.id) && !this.isAwaited(m))
      .slice(0, limit)
  }

  answerTo(questionId: string): Mail | undefined {
    if (this.core.policy.paused) return undefined
    return unreadMail(this.core.db, this.agentId, 1, questionId)[0]
  }

  private isAwaited({ envelope }: Mail): boolean {
    return envelope.type === 'answer' && envelope.replyTo !== undefined && this.awaited.has(envelope.replyTo)
  }

  /** Puts messages into the answer of a call. */
  take(call: LinkCall, messageIds: readonly string[]): void {
    for (const id of messageIds) {
      this.inHand.add(id)
      call.taken.add(id)
    }
  }

  /** Runs `fn` while answers to the question are kept for it. */
  async awaitingAnswer<T>(questionId: string, fn: () => Promise<T>): Promise<T> {
    this.awaited.add(questionId)
    try {
      return await fn()
    } finally {
      this.awaited.delete(questionId)
    }
  }

  /** Resolves with the first thing `poll` finds, or with undefined when time is up or the call is over. */
  wait<T>(call: LinkCall, ms: number, poll: () => T | undefined): Promise<T | undefined> {
    if (call.signal.aborted) return Promise.resolve(undefined)
    const ready = poll()
    if (ready !== undefined || ms <= 0) return Promise.resolve(ready)
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer)
        call.signal.removeEventListener('abort', giveUp)
        this.waiters.delete(look)
        this.refresh()
      }
      const giveUp = () => {
        stop()
        resolve(undefined)
      }
      const look = () => {
        try {
          const found = poll()
          if (found === undefined) return
          stop()
          resolve(found)
        } catch (e) {
          stop()
          reject(e)
        }
      }
      const timer = setTimeout(giveUp, ms)
      call.signal.addEventListener('abort', giveUp, { once: true })
      this.waiters.add(look)
      this.refresh()
    })
  }

  /** Something may have arrived. Calls that waited longest look first. */
  wake(): void {
    for (const look of [...this.waiters]) look()
  }

  // ---------- state ----------

  private stateAt(now: number): AgentStatus['state'] {
    if (this.calls.size === 0 && now - this.lastCallAt >= LINK_ONLINE_MS) return 'offline'
    if (this.waiters.size > 0) return 'waiting'
    return now < this.workingUntil ? 'working' : 'idle'
  }

  /** Tells the office when the state or the note changed: at once, or a little later when it just did. */
  refresh(): void {
    if (this.core.closed) return
    const agent = this.core.db.getAgent(this.agentId)
    if (!agent) return
    const now = this.core.now()
    const state = this.stateAt(now)
    const note = state === 'offline' ? undefined : this.note
    if (state === agent.status.state && note === agent.status.note) return
    const wait = Math.min(STATUS_EVERY_MS, this.changedAt + STATUS_EVERY_MS - now)
    if (wait > 0) {
      this.refreshLater ??= setTimeout(() => {
        this.refreshLater = undefined
        this.refresh()
      }, wait).unref()
      return
    }
    this.changedAt = now
    const since = state === agent.status.state ? agent.status.since : now
    this.core.directory.setStatus(
      agent.deviceId,
      agent.id,
      { state, since, ...(note !== undefined ? { note } : {}) },
      now,
    )
  }
}
