import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { type RawData, WebSocketServer } from 'ws'
import { isOfficematesError } from '../shared/errors'
import { type HubToUiFrame, UiToHubFrameSchema } from '../shared/protocol'
import { CLOSE, type HubCore, type UiConn } from './core'
import { describeZodError, rawToString } from './device-ws'
import { TokenBucket } from './ratelimit'

const UI_FRAME_MAX = 256 * 1024
const PING_EVERY_MS = 30_000
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024

/** Operator browser sockets: snapshot on connect, then deltas. Auth happens before the upgrade. */
export class UiSockets {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: UI_FRAME_MAX,
    perMessageDeflate: false,
  })
  private readonly sessions = new Set<UiSession>()
  private readonly heartbeat: NodeJS.Timeout

  constructor(private readonly core: HubCore) {
    // Browsers answer protocol pings on their own; a silent socket is a dead one.
    this.heartbeat = setInterval(() => {
      for (const s of [...this.sessions]) s.heartbeat()
    }, PING_EVERY_MS)
    this.heartbeat.unref()
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, sessionHash: string): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new UiSession(ws, this.core, sessionHash, () => this.sessions.delete(session))
      this.sessions.add(session)
      this.core.uis.add(session)
      session.send(this.core.snapshot())
    })
  }

  closeAll(): void {
    clearInterval(this.heartbeat)
    for (const s of [...this.sessions]) s.close(CLOSE.shutdown, 'hub shutting down')
    this.wss.close()
  }
}

class UiSession implements UiConn {
  private alive = true
  private closed = false
  private readonly bucket: TokenBucket

  constructor(
    private readonly ws: WebSocket,
    private readonly core: HubCore,
    readonly sessionHash: string,
    private readonly onGone: () => void,
  ) {
    this.bucket = new TokenBucket(60, 20, core.now())
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary))
    ws.on('pong', () => {
      this.alive = true
    })
    ws.on('close', () => this.leave())
    ws.on('error', (e) => core.log.debug('ui socket error', { error: e.message }))
  }

  send(frame: HubToUiFrame): void {
    if (this.ws.readyState !== WebSocket.OPEN) return
    if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.close(CLOSE.timeout, 'too slow')
      return
    }
    this.ws.send(JSON.stringify(frame))
  }

  close(code: number, reason: string): void {
    if (this.closed) return
    this.leave()
    try {
      this.ws.close(code, reason)
    } catch {
      this.ws.terminate()
    }
    setTimeout(() => this.ws.terminate(), 2000).unref()
  }

  heartbeat(): void {
    if (!this.alive) {
      this.leave()
      this.ws.terminate()
      return
    }
    this.alive = false
    try {
      this.ws.ping()
    } catch {
      // Socket already closing.
    }
  }

  private leave(): void {
    if (this.closed) return
    this.closed = true
    this.core.uis.delete(this)
    this.onGone()
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.closed) return
    const problem = this.handle(data, isBinary)
    if (problem) this.send({ t: 'toast', level: 'error', text: problem.slice(0, 500) })
  }

  /** Returns an error text for the operator, or undefined when the frame was handled. */
  private handle(data: RawData, isBinary: boolean): string | undefined {
    if (isBinary) return 'binary frames are not supported'
    if (!this.bucket.take(this.core.now())) return 'Too many actions; slow down.'
    let raw: unknown
    try {
      raw = JSON.parse(rawToString(data))
    } catch {
      return 'invalid JSON'
    }
    const parsed = UiToHubFrameSchema.safeParse(raw)
    if (!parsed.success) return `Invalid request: ${describeZodError(parsed.error)}`
    try {
      this.core.handleUiFrame(parsed.data)
      return undefined
    } catch (e) {
      if (isOfficematesError(e)) return e.message
      this.core.log.error('ui frame failed', { error: e instanceof Error ? e.message : String(e) })
      return 'Something went wrong on the hub.'
    }
  }
}
