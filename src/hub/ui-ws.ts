import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { type RawData, WebSocketServer } from 'ws'
import { isOfficematesError } from '../shared/errors'
import { type HubToUiFrame, ReqIdSchema, UI_PROTOCOL, UiToHubFrameSchema } from '../shared/protocol'
import { CLOSE, type HubCore, type UiConn } from './core'
import { describeZodError, rawToString } from './device-ws'
import { TokenBucket } from './ratelimit'

const UI_FRAME_MAX = 256 * 1024
const PING_EVERY_MS = 30_000
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024
/** Frames per operator socket: a burst, then a steady rate. Every frame counts, control frames too. */
const FRAME_BURST = 60
const FRAME_PER_SECOND = 20
/** Frames past the budget (unanswered) before the socket is closed. */
const OVER_BUDGET_MAX = FRAME_BURST
/** Malformed frames answered with a toast: a burst, then 1 per 6 s; past that the socket is closed. */
const PROTOCOL_ERROR_BURST = 10
const PROTOCOL_ERRORS_PER_SECOND = 1 / 6

/** Operator browser sockets: snapshot on connect, then deltas. Auth happens before the upgrade. */
export class UiSockets {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: UI_FRAME_MAX,
    perMessageDeflate: false,
    // Browsers never ping; a ping is a frame like any other, counted against the socket's budget.
    autoPong: false,
    // The other entry is the page key, which has no place in an answer.
    handleProtocols: (offered) => offered.has(UI_PROTOCOL) && UI_PROTOCOL,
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
      try {
        session.send(this.core.snapshot())
      } catch (e) {
        // Without a snapshot the console shows nothing; say so instead of leaving it hanging.
        this.core.log.error('could not build the office snapshot', {
          error: e instanceof Error ? e.message : String(e),
        })
        session.close(1011, 'snapshot failed')
      }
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
  private readonly errorBudget: TokenBucket
  private overBudget = 0

  constructor(
    private readonly ws: WebSocket,
    private readonly core: HubCore,
    readonly sessionHash: string,
    private readonly onGone: () => void,
  ) {
    const now = core.now()
    this.bucket = new TokenBucket(FRAME_BURST, FRAME_PER_SECOND, now)
    this.errorBudget = new TokenBucket(PROTOCOL_ERROR_BURST, PROTOCOL_ERRORS_PER_SECOND, now)
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary))
    ws.on('ping', () => {
      if (this.closed || !this.admit(this.core.now())) return
      try {
        this.ws.pong()
      } catch {
        // Socket closing.
      }
    })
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

  close(code: number, reason: string, graceMs = 2000): void {
    if (this.closed) return
    this.leave()
    try {
      this.ws.close(code, reason)
    } catch {
      this.ws.terminate()
    }
    setTimeout(() => this.ws.terminate(), graceMs).unref()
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

  /** Ends a socket that broke the protocol: one toast, close 4400, nothing more read from it. */
  private abuse(text: string): void {
    if (this.closed) return
    this.send({ t: 'toast', level: 'error', text })
    this.close(CLOSE.badRequest, 'protocol error', 500)
    try {
      this.ws.pause()
    } catch {
      // Already closed.
    }
  }

  /** Every frame is counted before anything else is done with it. */
  private admit(now: number): boolean {
    if (this.bucket.take(now)) {
      this.overBudget = 0
      return true
    }
    if (++this.overBudget > OVER_BUDGET_MAX) this.abuse('Too many actions. Reload the page to reconnect.')
    return false
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.closed) return
    const now = this.core.now()
    const admitted = this.admit(now)
    if (this.closed) return
    if (isBinary) {
      this.abuse('Binary frames are not supported. Reload the page to reconnect.')
      return
    }
    const raw = parseJson(data)
    const reqId = reqIdOf(raw)
    const outcome = admitted ? this.handle(raw) : { error: 'Too many actions; slow down.' }
    if (outcome.protocol && !this.errorBudget.take(now)) {
      this.abuse('Too many invalid requests. Reload the page to reconnect.')
      return
    }
    if (reqId !== undefined) this.answer(reqId, outcome)
    // Past the budget only the first frame of a burst gets a toast.
    else if (outcome.error !== undefined && (admitted || this.overBudget === 1)) {
      this.send({ t: 'toast', level: 'error', text: outcome.error.slice(0, 500) })
    }
  }

  /** The one result a frame with a reqId gets, after everything the frame caused. */
  private answer(reqId: string, { id, error }: Outcome): void {
    this.send({
      t: 'result',
      reqId,
      ok: error === undefined,
      ...(id !== undefined ? { id } : {}),
      ...(error !== undefined ? { error: error.slice(0, 500) } : {}),
    })
  }

  private handle(raw: unknown): Outcome {
    if (raw === undefined) return { error: 'invalid JSON', protocol: true }
    const parsed = UiToHubFrameSchema.safeParse(raw)
    if (!parsed.success) {
      return { error: `Invalid request: ${describeZodError(parsed.error)}`, protocol: true }
    }
    try {
      // Audit rows for this frame name the session and address behind this socket.
      const id = this.core.auth.asSession(this.sessionHash, () => this.core.handleUiFrame(parsed.data))
      return id === undefined ? {} : { id }
    } catch (e) {
      if (isOfficematesError(e)) return { error: e.message }
      this.core.log.error('ui frame failed', { error: e instanceof Error ? e.message : String(e) })
      return { error: 'Something went wrong in the office.' }
    }
  }
}

/** What became of one frame. */
interface Outcome {
  /** What the frame created, if anything. */
  id?: string
  /** Why it failed, for the operator. */
  error?: string
  /** The frame itself was malformed, which counts against the socket. */
  protocol?: boolean
}

/** Undefined when the frame is not JSON. */
function parseJson(data: RawData): unknown {
  try {
    return JSON.parse(rawToString(data))
  } catch {
    return undefined
  }
}

/** The reqId of any frame that has a usable one, however wrong the rest of it is. */
function reqIdOf(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || !('reqId' in raw)) return undefined
  const parsed = ReqIdSchema.safeParse(raw.reqId)
  return parsed.success ? parsed.data : undefined
}
