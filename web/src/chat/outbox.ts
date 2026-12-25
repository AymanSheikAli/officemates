// What the person sent and the hub has not confirmed yet. A message that fails stays visible with its text
// until it is sent again or thrown away, so nothing that was typed gets lost.

import { Observable } from '../app/observable'
import type { Outcome } from '../net/requests'
import type { ChatView } from './views'

export interface Draft {
  /** The chat it was written in. */
  view: ChatView
  /** Agents it is for. Empty in a meeting, where everybody in the room gets it. */
  recipients: readonly string[]
  /** The person wrote to the whole office. */
  everyone: boolean
  replyTo?: string | undefined
  text: string
}

export interface Outgoing extends Draft {
  id: string
  /** Wall-clock ms. */
  at: number
  state: 'sending' | 'failed'
  error: string | null
  /** The connection dropped: it may have arrived all the same. */
  unknown: boolean
}

export class Outbox extends Observable<{ items: readonly Outgoing[] }> {
  private seq = 0

  constructor(
    private readonly deliver: (draft: Draft) => Promise<Outcome>,
    private readonly now: () => number,
  ) {
    super({ items: [] })
  }

  async send(draft: Draft): Promise<Outcome> {
    const id = `out-${++this.seq}`
    const item: Outgoing = { ...draft, id, at: this.now(), state: 'sending', error: null, unknown: false }
    this.set({ items: [...this.get().items, item] })
    return this.attempt(item)
  }

  async retry(id: string): Promise<Outcome | null> {
    const item = this.find(id)
    if (item?.state !== 'failed') return null
    this.patch(id, { state: 'sending', error: null, unknown: false, at: this.now() })
    return this.attempt(item)
  }

  /** Takes a message out again and returns it, for "Edit" and "Delete". */
  remove(id: string): Outgoing | undefined {
    const item = this.find(id)
    this.set({ items: this.get().items.filter((o) => o.id !== id) })
    return item
  }

  /** The hub has just sent this message back: it is in the chat now, so the copy here goes. */
  confirm(text: string): void {
    const item = this.get().items.find((o) => o.state === 'sending' && o.text === text)
    if (item) this.remove(item.id)
  }

  /** After a reconnect: what the hub does have after all was not lost. `arrived` is told the text. */
  reconcile(arrived: (item: Outgoing) => boolean): void {
    const items = this.get().items.filter((o) => !(o.unknown && arrived(o)))
    if (items.length !== this.get().items.length) this.set({ items })
  }

  private async attempt(item: Outgoing): Promise<Outcome> {
    const outcome = await this.deliver(item)
    if (outcome.ok) this.remove(item.id)
    else
      this.patch(item.id, {
        state: 'failed',
        error: outcome.error ?? 'The office refused it.',
        unknown: outcome.unknown === true,
      })
    return outcome
  }

  private find(id: string): Outgoing | undefined {
    return this.get().items.find((o) => o.id === id)
  }

  private patch(id: string, patch: Partial<Outgoing>): void {
    this.set({ items: this.get().items.map((o) => (o.id === id ? { ...o, ...patch } : o)) })
  }
}
