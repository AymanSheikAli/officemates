// Remembers, per hub and browser, how far the person has read.

import type { UiMessage } from '../../../src/shared/protocol'
import { Observable } from '../app/observable'
import { isRecord, saved } from '../app/storage'
import type { ChatView } from '../chat/views'
import { markAllRead, markRead, type ReadMarks } from './unread'

function restore(raw: unknown): ReadMarks | null {
  if (!isRecord(raw)) return null
  return Object.fromEntries(
    Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'),
  )
}

export class Reads extends Observable<{ marks: ReadMarks }> {
  private key: string | null = null

  constructor() {
    super({ marks: {} })
  }

  /** On every snapshot. A browser that is new to this hub starts with everything read. */
  open(hubId: string, messages: readonly UiMessage[]): void {
    const key = `read.${hubId}`
    if (this.key === key) return
    this.key = key
    this.keep(restore(saved.get(key)) ?? markAllRead(messages))
  }

  read(view: ChatView, messages: readonly UiMessage[]): void {
    const marks = markRead(messages, this.get().marks, view)
    if (marks !== this.get().marks) this.keep(marks)
  }

  private keep(marks: ReadMarks): void {
    this.set({ marks })
    if (this.key) saved.set(this.key, marks)
  }
}
