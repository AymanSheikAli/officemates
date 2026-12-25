import type { Envelope } from '../shared/protocol'
import type { InboxItem } from './types'

// Questions this machine's agents asked. An answer goes straight to the ask call that still waits for it;
// a later one is delivered like any message and carries the question, which the agent may have forgotten by then.

const REMEMBERED_MAX = 200
const QUESTION_MAX = 1_000

type Resolve = (answer: InboxItem) => void

interface Waiting {
  agentId: string
  resolve: Resolve
}

export class Asks {
  private readonly waiting = new Map<string, Waiting>()
  private readonly questions = new Map<string, string>()

  /** Notes a question about to be sent. The returned function gives up waiting for its answer. */
  open(askId: string, agentId: string, question: string, resolve: Resolve): () => void {
    this.remember(askId, question)
    const mine: Waiting = { agentId, resolve }
    this.waiting.set(askId, mine)
    return () => {
      if (this.waiting.get(askId) === mine) this.waiting.delete(askId)
    }
  }

  /** The question a message answers, if one of this machine's agents asked it lately. */
  questionOf(env: Envelope): string | undefined {
    return env.type === 'answer' && env.replyTo ? this.questions.get(env.replyTo) : undefined
  }

  /** Takes the ask call of this agent that waits for the answer. */
  claim(env: Envelope, agentId: string): Resolve | undefined {
    if (env.type !== 'answer' || !env.replyTo) return undefined
    const waiting = this.waiting.get(env.replyTo)
    if (waiting?.agentId !== agentId) return undefined
    this.waiting.delete(env.replyTo)
    return waiting.resolve
  }

  private remember(askId: string, question: string): void {
    this.questions.set(askId, question.slice(0, QUESTION_MAX))
    for (const id of this.questions.keys()) {
      if (this.questions.size <= REMEMBERED_MAX) break
      this.questions.delete(id)
    }
  }
}
