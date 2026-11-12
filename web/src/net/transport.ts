// How the UI talks to a hub: the live socket + REST, or the fixture's simulated hub. Panels only see this.

import type { UiToHubFrame } from '../../../src/shared/protocol'

export interface RestError {
  code: string
  message: string
}

export interface RestResult<T> {
  ok: boolean
  status: number
  data: T | null
  /** Raw text for non-JSON responses (meeting export). */
  text?: string
  error: RestError | null
}

export interface Transport {
  readonly mode: 'live' | 'fixture'
  /** Sends an operator frame; false when not connected. */
  send(frame: UiToHubFrame): boolean
  request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<RestResult<T>>
  start(): void
  stop(): void
}
