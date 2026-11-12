import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { type RawData, WebSocketServer } from 'ws'
import {
  handshakePayload,
  randomToken,
  SIGNED_DEVICE_FRAMES,
  signBytes,
  signedFramePayload,
} from '../shared/crypto'
import { isOfficematesError, OfficematesError } from '../shared/errors'
import { LIMITS } from '../shared/limits'
import { type DeviceToHubFrame, DeviceToHubFrameSchema, type HubToDeviceFrame } from '../shared/protocol'
import { CLOSE, type DeviceConnInfo, type HubCore, type PendingConn } from './core'
import { TokenBucket } from './ratelimit'

const AUTH_TIMEOUT_MS = 10_000
const MAX_UNAUTHENTICATED = 256
/** A machine that stops reading its socket is cut off instead of growing our memory. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024

export function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/** reqId of a frame we could not parse, so the error still reaches the right caller. */
export function extractReqId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || !('reqId' in raw)) return undefined
  const r = (raw as { reqId: unknown }).reqId
  return typeof r === 'string' && r.length > 0 && r.length <= 64 ? r : undefined
}

export function describeZodError(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[]
}) {
  const issue = error.issues[0]
  if (!issue) return 'invalid frame'
  return issue.path.length ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message
}

export class DeviceSockets {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: LIMITS.FRAME_MAX,
    perMessageDeflate: false,
  })
  private readonly sessions = new Set<DeviceSession>()

  constructor(private readonly core: HubCore) {}

  /** False when too many sockets are still unauthenticated; the caller answers 503. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ip: string): boolean {
    let unauthenticated = 0
    for (const s of this.sessions) if (s.unauthenticated) unauthenticated++
    if (unauthenticated >= MAX_UNAUTHENTICATED) return false
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new DeviceSession(ws, this.core, ip, () => this.sessions.delete(session))
      this.sessions.add(session)
    })
    return true
  }

  closeAll(): void {
    for (const s of [...this.sessions]) s.close(CLOSE.shutdown, 'hub shutting down')
    this.wss.close()
  }
}

type State = 'challenge' | 'pending' | 'authed' | 'closed'

/** One device socket: challenge -> auth -> (pending ->) authenticated frames. */
class DeviceSession implements PendingConn {
  deviceId = ''
  info: DeviceConnInfo = { version: '', hostname: '', platform: '' }
  lastFrameAt: number
  private state: State = 'challenge'
  private readonly nonce = randomToken(24)
  private readonly bucket: TokenBucket
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly ws: WebSocket,
    private readonly core: HubCore,
    readonly remoteAddress: string,
    private readonly onGone: () => void,
  ) {
    const now = core.now()
    this.lastFrameAt = now
    this.bucket = new TokenBucket(200, 50, now)
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary))
    ws.on('close', () => this.onSocketClosed())
    ws.on('error', (e) => core.log.debug('device socket error', { error: e.message }))
    const hubId = core.identity.id
    const hubSig = signBytes(core.identity.privateKey, handshakePayload.challenge(hubId, this.nonce, now))
    this.send({ t: 'challenge', nonce: this.nonce, hubId, ts: now, hubSig })
    this.timer = setTimeout(() => {
      if (this.state === 'challenge') this.close(CLOSE.timeout, 'authentication timeout')
    }, AUTH_TIMEOUT_MS)
    this.timer.unref()
  }

  get unauthenticated(): boolean {
    return this.state === 'challenge'
  }

  send(frame: HubToDeviceFrame): void {
    if (this.ws.readyState !== WebSocket.OPEN) return
    if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.core.log.warn('device is not reading its socket; disconnecting', { deviceId: this.deviceId })
      this.close(CLOSE.timeout, 'too slow')
      return
    }
    this.ws.send(JSON.stringify(this.sign(frame)))
  }

  /**
   * Frames that change what the machine does are signed for this device (the welcome also for this
   * handshake), so a relay on a plain ws:// link can neither forge nor replay them elsewhere.
   */
  private sign(frame: HubToDeviceFrame): HubToDeviceFrame {
    if (!SIGNED_DEVICE_FRAMES.has(frame.t) || !this.deviceId) return frame
    const { sig: _old, ...rest } = frame as HubToDeviceFrame & { sig?: string }
    const body: Record<string, unknown> = JSON.parse(JSON.stringify(rest))
    if ((frame.t === 'policy' || frame.t === 'control') && body.ts === undefined) body.ts = this.core.now()
    const payload = signedFramePayload(this.deviceId, body, frame.t === 'welcome' ? this.nonce : undefined)
    return { ...body, sig: signBytes(this.core.identity.privateKey, payload) } as HubToDeviceFrame
  }

  /** Closes the socket. The hub forgets the connection immediately rather than waiting for the close handshake. */
  close(code: number, reason: string): void {
    if (this.state === 'closed') return
    this.leave()
    try {
      this.ws.close(code, reason)
    } catch {
      this.ws.terminate()
    }
    setTimeout(() => this.ws.terminate(), 2000).unref()
  }

  promote(): void {
    if (this.state !== 'pending') return
    if (this.timer) clearTimeout(this.timer)
    this.core.directory.removePending(this)
    this.state = 'authed'
    this.lastFrameAt = this.core.now()
    this.core.directory.deviceConnected(this)
  }

  private leave(): void {
    const was = this.state
    this.state = 'closed'
    if (this.timer) clearTimeout(this.timer)
    if (was === 'authed') this.core.directory.deviceDisconnected(this)
    if (was === 'pending') this.core.directory.removePending(this)
    this.onGone()
  }

  private onSocketClosed(): void {
    if (this.state !== 'closed') this.leave()
  }

  private reply(reqId: string | undefined, e: unknown): void {
    const err = isOfficematesError(e) ? e : new OfficematesError('internal', 'internal error')
    if (!isOfficematesError(e)) {
      this.core.log.error('device frame failed', { error: e instanceof Error ? e.message : String(e) })
    }
    const frame: Extract<HubToDeviceFrame, { t: 'error' }> = {
      t: 'error',
      code: err.code,
      message: err.message.slice(0, 2000),
    }
    if (reqId !== undefined) frame.reqId = reqId
    const retry = err.details?.retryAfterMs
    if (typeof retry === 'number') frame.retryAfterMs = Math.max(0, Math.ceil(retry))
    this.send(frame)
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.state === 'closed') return
    const now = this.core.now()
    this.lastFrameAt = now
    try {
      if (isBinary) {
        this.reply(undefined, new OfficematesError('bad_request', 'binary frames are not supported'))
        return
      }
      let raw: unknown
      try {
        raw = JSON.parse(rawToString(data))
      } catch {
        this.reply(undefined, new OfficematesError('bad_request', 'invalid JSON'))
        if (this.state === 'challenge') this.close(CLOSE.badRequest, 'invalid handshake')
        return
      }
      const reqId = extractReqId(raw)
      if (!this.bucket.take(now)) {
        this.reply(reqId, new OfficematesError('rate_limited', 'too many frames', { retryAfterMs: 1000 }))
        return
      }
      const parsed = DeviceToHubFrameSchema.safeParse(raw)
      if (!parsed.success) {
        this.reply(
          reqId,
          new OfficematesError('bad_request', `invalid frame: ${describeZodError(parsed.error)}`),
        )
        if (this.state === 'challenge') this.close(CLOSE.badRequest, 'invalid handshake')
        return
      }
      const frame = parsed.data
      if (this.state === 'challenge') {
        this.onAuth(frame)
        return
      }
      if (this.state === 'pending') {
        if (frame.t === 'ping') this.send({ t: 'pong' })
        else this.reply(reqId, new OfficematesError('pending', 'waiting for operator approval'))
        return
      }
      this.dispatch(frame, 'reqId' in frame ? frame.reqId : undefined)
    } catch (e) {
      // Last line of defence: one bad frame never takes the hub down.
      this.reply(undefined, e)
    }
  }

  private onAuth(frame: DeviceToHubFrame): void {
    if (frame.t !== 'auth') {
      this.reply(undefined, new OfficematesError('bad_request', 'authenticate first'))
      this.close(CLOSE.badRequest, 'authenticate first')
      return
    }
    if (this.timer) clearTimeout(this.timer)
    const outcome = this.core.directory.authenticate(frame, this.nonce, this.remoteAddress)
    if (outcome.kind === 'reject') {
      this.send({ t: 'error', code: outcome.code, message: outcome.message })
      this.close(outcome.closeCode, outcome.code)
      return
    }
    this.deviceId = outcome.device.id
    this.info = { version: frame.version, hostname: frame.hostname, platform: frame.platform }
    if (outcome.kind === 'pending') {
      this.state = 'pending'
      this.send({
        t: 'error',
        code: 'pending',
        message: 'this machine is waiting for the operator to approve it',
      })
      this.core.directory.addPending(this)
      this.timer = setTimeout(
        () => this.close(CLOSE.pendingExpired, 'still waiting for approval'),
        this.core.pendingHoldMs,
      )
      this.timer.unref()
      return
    }
    this.state = 'authed'
    this.core.directory.deviceConnected(this)
  }

  private dispatch(frame: DeviceToHubFrame, reqId: string | undefined): void {
    try {
      const data = this.core.handleDeviceFrame(this, frame)
      if (reqId !== undefined) this.send(data === undefined ? { t: 'ok', reqId } : { t: 'ok', reqId, data })
    } catch (e) {
      this.reply(reqId, e)
    }
  }
}
