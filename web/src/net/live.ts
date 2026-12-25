// Live transport: the operator WebSocket (/ws/ui) with reconnect + backoff, and same-origin REST calls.
// Every incoming frame is validated with the shared schema before it reaches the store.

import {
  HubToUiFrameSchema,
  NO_PAGE_KEY,
  PAGE_KEY_HEADER,
  UI_PROTOCOL,
  type UiToHubFrame,
  UiToHubFrameSchema,
  WS_PATHS,
} from '../../../src/shared/protocol'
import { olderOf, VERSION } from '../../../src/shared/version'
import { isRecord } from '../app/storage'
import type { Clock } from '../office/clock'
import type { Store } from '../state/store'
import { pageKey } from './page-key'
import type { RestResult, Transport } from './transport'

export interface LiveOptions {
  store: Store
  clock: Clock
  /** The session is gone (logged out elsewhere, token rotated): show the login screen. */
  onUnauthorized(): void
}

const BACKOFF_MIN = 1000
const BACKOFF_MAX = 30_000
const PING_EVERY = 45_000

export function wsUrl(path: string = WS_PATHS.ui): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}${path}`
}

/** What a person can do about it, when the hub itself gave no reason. */
function statusText(status: number): string {
  if (status === 413) return 'That is too large.'
  if (status === 429) return 'Too many requests. Wait a minute and try again.'
  if (status >= 502 && status <= 504) return 'The office does not answer right now. Try again in a moment.'
  return `The office could not do that (HTTP ${status}).`
}

/** Read before the rest of a snapshot, because the one of a newer office may not fit this page any more. */
function officeVersion(frame: unknown): string | null {
  if (!isRecord(frame) || frame.t !== 'snapshot' || !isRecord(frame.hub)) return null
  return typeof frame.hub.version === 'string' ? frame.hub.version : null
}

export async function rest<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<RestResult<T>> {
  try {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        [PAGE_KEY_HEADER]: pageKey() ?? NO_PAGE_KEY,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const type = res.headers.get('content-type') ?? ''
    if (!type.includes('application/json')) {
      const text = await res.text()
      return {
        ok: res.ok,
        status: res.status,
        data: null,
        text,
        error: res.ok ? null : { code: 'http', message: statusText(res.status) },
      }
    }
    const json = (await res.json()) as unknown
    if (!res.ok) {
      const e = (json as { error?: { code?: string; message?: string } }).error
      return {
        ok: false,
        status: res.status,
        data: null,
        error: { code: e?.code ?? 'http', message: e?.message ?? statusText(res.status) },
      }
    }
    return { ok: true, status: res.status, data: json as T, error: null }
  } catch {
    return {
      ok: false,
      status: 0,
      data: null,
      error: { code: 'network', message: 'The office does not answer. Check that it is running.' },
    }
  }
}

export class LiveTransport implements Transport {
  readonly mode = 'live' as const
  private ws: WebSocket | null = null
  private backoff = BACKOFF_MIN
  private timer: ReturnType<typeof setTimeout> | null = null
  private ping: ReturnType<typeof setInterval> | null = null
  private stopped = false
  private invalid = 0

  constructor(private readonly opts: LiveOptions) {}

  start(): void {
    this.stopped = false
    this.connect()
    this.ping = setInterval(() => this.send({ t: 'ping' }), PING_EVERY)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    if (this.ping) clearInterval(this.ping)
    this.ws?.close(1000, 'bye')
    this.ws = null
  }

  private connect(): void {
    if (this.stopped) return
    const { store, clock } = this.opts
    store.setConn(store.get().ready ? 'reconnecting' : 'connecting')
    const key = pageKey()
    let ws: WebSocket
    try {
      ws = new WebSocket(wsUrl(), key ? [UI_PROTOCOL, key] : [UI_PROTOCOL])
    } catch {
      this.retry()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      store.setConn('live')
    }
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return
      let raw: unknown
      try {
        raw = JSON.parse(ev.data)
      } catch {
        return
      }
      const version = officeVersion(raw)
      if (version) store.setOutdated(olderOf(VERSION, version))
      const parsed = HubToUiFrameSchema.safeParse(raw)
      if (!parsed.success) {
        this.invalid++
        if (this.invalid <= 3)
          console.warn('ignored a frame that does not match the protocol', parsed.error.issues[0])
        return
      }
      if (parsed.data.t === 'snapshot') this.backoff = BACKOFF_MIN
      const t = clock.now()
      store.apply(parsed.data, t, clock.wall(t))
    }
    ws.onclose = (ev) => {
      if (this.ws !== ws) return
      this.ws = null
      if (this.stopped) return
      // 4401: the session ended (logout, expiry, token rotation). 1006 can also be a refused upgrade.
      if (ev.code === 4401) {
        this.opts.onUnauthorized()
        return
      }
      void rest<{ authenticated: boolean }>('GET', '/api/session').then((r) => {
        if (r.ok && r.data && !r.data.authenticated) this.opts.onUnauthorized()
        else this.retry()
      })
    }
    ws.onerror = () => {
      // onclose follows and decides what to do.
    }
  }

  private retry(): void {
    if (this.stopped) return
    this.opts.store.setConn(this.opts.store.get().ready ? 'reconnecting' : 'offline')
    const wait = Math.min(BACKOFF_MAX, this.backoff) * (0.7 + Math.random() * 0.6)
    this.backoff = Math.min(BACKOFF_MAX, this.backoff * 2)
    this.timer = setTimeout(() => this.connect(), wait)
  }

  send(frame: UiToHubFrame): boolean {
    const parsed = UiToHubFrameSchema.safeParse(frame)
    if (!parsed.success || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(parsed.data))
    return true
  }

  request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<RestResult<T>> {
    return rest<T>(method, path, body)
  }
}
