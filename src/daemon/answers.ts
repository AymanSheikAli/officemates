import { errorMessage, isOfficematesError } from '../shared/errors'
import { newMessageId } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'
import type { ScrubResult } from './policy/scrub'

// The final text of a turn on its way to the operator. The session has already stopped when it goes out, so
// nobody notices a failure: an answer the hub could not take is kept for a while and tried again.

const UNSENT_MAX = 20
const RETRY_MS = 5_000
/** The link is down: the next welcome sends what waits. */
const LINK_DOWN = new Set(['unavailable', 'pending'])
/** The hub is slow or asks to wait. */
const HUB_BUSY = new Set(['timeout', 'rate_limited'])

export interface Answer {
  /** Kept over every attempt, so an answer whose confirmation got lost is not posted twice. */
  id: string
  agentId: string
  replyTo: string
  text: string
  redactions?: ScrubResult
}

/** Cuts at a line break near the end when there is one, and closes a code block the cut left open. */
export function cutAnswer(text: string, note: string, max: number = LIMITS.TEXT_MAX): string {
  if (text.length <= max) return text
  const closing = '\n```'
  const room = max - note.length - closing.length - 2
  let cut = text.slice(0, room)
  const line = cut.lastIndexOf('\n')
  if (line > room / 2) cut = cut.slice(0, line)
  else if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  const fences = cut.match(/^ {0,3}```/gm)?.length ?? 0
  return `${cut.trimEnd()}${fences % 2 === 1 ? closing : ''}\n\n${note}`
}

export class AnswerOutbox {
  private unsent: Answer[] = []
  private sending = false
  private retry: NodeJS.Timeout | undefined

  constructor(
    private readonly send: (answer: Answer) => Promise<unknown>,
    private readonly log: Logger,
    private readonly retryMs = RETRY_MS,
  ) {}

  get size(): number {
    return this.unsent.length
  }

  post(answer: Omit<Answer, 'id'>): void {
    this.unsent.push({ id: newMessageId(), ...answer })
    while (this.unsent.length > UNSENT_MAX) this.drop('too many unsent answers')
    void this.flush()
  }

  /** Sends what waits, oldest first. Called for a new answer and whenever the hub connection is back. */
  async flush(): Promise<void> {
    if (this.sending) return
    this.sending = true
    clearTimeout(this.retry)
    try {
      for (let next = this.unsent[0]; next; next = this.unsent[0]) {
        const sent = await this.attempt(next)
        if (!sent) return
        this.unsent = this.unsent.filter((a) => a !== next)
      }
    } finally {
      this.sending = false
    }
  }

  close(): void {
    clearTimeout(this.retry)
    this.unsent = []
  }

  /** False when it has to wait. An answer the hub refuses for good is logged and counts as done. */
  private async attempt(answer: Answer): Promise<boolean> {
    try {
      await this.send(answer)
      return true
    } catch (e) {
      const code = isOfficematesError(e) ? e.code : 'internal'
      if (LINK_DOWN.has(code) || HUB_BUSY.has(code)) {
        this.log.info('an answer to the operator waits for the hub', { replyTo: answer.replyTo, code })
        if (HUB_BUSY.has(code)) this.retryLater()
        return false
      }
      // The hub has this id already: an earlier attempt arrived although its confirmation did not.
      if (code !== 'conflict')
        this.log.warn('could not send an answer to the operator', {
          replyTo: answer.replyTo,
          error: errorMessage(e),
        })
      return true
    }
  }

  private retryLater(): void {
    this.retry = setTimeout(() => void this.flush(), this.retryMs)
    this.retry.unref()
  }

  private drop(reason: string): void {
    const gone = this.unsent.shift()
    if (gone) this.log.warn('dropped an answer to the operator', { replyTo: gone.replyTo, reason })
  }
}
