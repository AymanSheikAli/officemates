// A tiny observable store around the pure reducer. Listeners get the new state plus the frame that caused
// it and its scene time, so the office renderer can animate events (bubbles, envelopes, walks) while the
// panels simply re-render from state.

import type { HubToUiFrame } from '../../../src/shared/protocol'
import {
  applyFrame,
  dismissToast,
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

  apply(frame: HubToUiFrame, at: number, wallNow: number): void {
    const next = applyFrame(this.state, frame, wallNow)
    if (next === this.state) return
    this.state = next
    this.emit({ frame, at })
  }

  toast(level: ToastLevel, text: string, wallNow: number): void {
    this.state = pushToast(this.state, level, text, wallNow)
    this.emit(null)
  }

  dismissToast(id: number): void {
    const next = dismissToast(this.state, id)
    if (next === this.state) return
    this.state = next
    this.emit(null)
  }

  setConn(conn: ConnState): void {
    if (conn === this.conn) return
    this.conn = conn
    this.state = { ...this.state, rev: this.state.rev + 1 }
    this.emit(null)
  }

  reset(): void {
    this.state = { ...initialState(), toasts: [], rev: this.state.rev + 1 }
    this.emit(null)
  }
}
