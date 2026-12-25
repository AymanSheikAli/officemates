// What the person is writing in each chat. It survives switching chats and reloading the tab.

import { type ChatView, chatKey } from '../chat/views'
import { Observable } from './observable'
import { isRecord, tab } from './storage'

export interface DraftText {
  text: string
  /** Agents picked before; they stay selected until the person takes them out. */
  keep: readonly string[]
  /** The message this answers. */
  replyTo: string | null
}

const EMPTY: DraftText = { text: '', keep: [], replyTo: null }
const KEY = 'drafts'

interface State {
  byChat: Readonly<Record<string, DraftText>>
  /** Goes up when the writing box should take the focus. */
  focus: number
}

function restore(raw: unknown): Record<string, DraftText> {
  const out: Record<string, DraftText> = {}
  if (!isRecord(raw)) return out
  for (const [key, d] of Object.entries(raw)) {
    if (!isRecord(d) || typeof d.text !== 'string' || !Array.isArray(d.keep)) continue
    out[key] = {
      text: d.text,
      keep: d.keep.filter((id): id is string => typeof id === 'string'),
      replyTo: typeof d.replyTo === 'string' ? d.replyTo : null,
    }
  }
  return out
}

export class Drafts extends Observable<State> {
  constructor() {
    super({ byChat: restore(tab.get(KEY)), focus: 0 })
  }

  of(view: ChatView): DraftText {
    return this.get().byChat[chatKey(view)] ?? EMPTY
  }

  update(view: ChatView, patch: Partial<DraftText>): void {
    const byChat = { ...this.get().byChat, [chatKey(view)]: { ...this.of(view), ...patch } }
    this.set({ byChat })
    tab.set(KEY, byChat)
  }

  /** Puts the cursor into the writing box of the open chat. */
  focus(): void {
    this.set({ focus: this.get().focus + 1 })
  }

  clear(): void {
    this.set({ byChat: {} })
    tab.set(KEY, null)
  }
}
