// A tiny observable store around the pure reducer. Listeners get the new state plus the frame that caused
// it and its scene time, so the office renderer can animate events (bubbles, envelopes, walks) while the
// panels simply re-render from state.

import type { HistoryPage, HubToUiFrame } from '../../../src/shared/protocol'
import type { ChatView } from '../chat/views'
import {
  addOlder,
  applyFrame,
  dismissToast,
  dropOlder,
  initialState,
  type OfficeState,
  pushToast,
  type ToastLevel,
} from './reducer'

export type ConnState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'fixture'

export interface FrameEvent {
  frame: HubToUiFrame
  /** Scene time in seconds the frame was applied at. */
  at: number
}

export type Listener = (state: OfficeState, event: FrameEvent | null) => void

export class Store {
  private state: OfficeState = initialState()
  private readonly listeners = new Set<Listener>()
  conn: ConnState = 'connecting'
  /**
   * Set when the page and the office are of different releases. The page is the older one after an update while
   * it stayed open. The office is, when a new version was installed and it still has to be started again.
   */
  outdated: 'page' | 'office' | null = null

  get(): OfficeState {
    return this.state
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private emit(event: FrameEvent | null): void {
    for (const fn of [...this.listeners]) fn(this.state, event)
  }

  private change(next: OfficeState): void {
    if (next === this.state) return
    this.state = next
    this.emit(null)
  }

  apply(frame: HubToUiFrame, at: number, wallNow: number): void {
    const next = applyFrame(this.state, frame, wallNow)
    // A result changes nothing here, but whoever sent the request is waiting for it.
    if (next === this.state && frame.t !== 'result') return
    this.state = next
    this.emit({ frame, at })
  }

  addOlder(view: ChatView, before: string | undefined, page: HistoryPage): void {
    this.change(addOlder(this.state, view, before, page))
  }

  dropOlder(view: ChatView): void {
    this.change(dropOlder(this.state, view))
  }

  toast(level: ToastLevel, text: string, wallNow: number): void {
    this.state = pushToast(this.state, level, text, wallNow)
    this.emit(null)
  }

  dismissToast(id: number): void {
    this.change(dismissToast(this.state, id))
  }

  setConn(conn: ConnState): void {
    if (conn === this.conn) return
    this.conn = conn
    this.touch()
  }

  setOutdated(outdated: Store['outdated']): void {
    if (outdated === this.outdated) return
    this.outdated = outdated
    this.touch()
  }

  /** Something beside the state changed, which is seen by whoever reads the state. */
  private touch(): void {
    this.state = { ...this.state, rev: this.state.rev + 1 }
    this.emit(null)
  }

  reset(): void {
    this.state = { ...initialState(), toasts: [], rev: this.state.rev + 1 }
    this.emit(null)
  }
}
