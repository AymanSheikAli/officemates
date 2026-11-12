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
import { addressKey, isLoopbackAddress } from './http'
import { SlidingWindowLimiter, TokenBucket } from './ratelimit'

/** Sockets still in the challenge, hub-wide and per client address (IPv6: per /64). */
const MAX_UNAUTHENTICATED = 256
const MAX_UNAUTHENTICATED_PER_ADDRESS = 8
/** Device socket attempts per client address and minute. */
const UPGRADES_PER_ADDRESS = [{ windowMs: 60_000, max: 120 }]
/**
 * Bytes a socket may send before it authenticated. The auth frame is a few hundred bytes; anything bigger
 * would only make the hub buffer a partial frame for an anonymous client.
 */
const PRE_AUTH_MAX_BYTES = 64 * 1024
/** A machine that stops reading its socket is cut off instead of growing our memory. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024

export type UpgradeOutcome = 'ok' | 'busy' | 'rate_limited'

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
  private readonly attempts = new SlidingWindowLimiter(UPGRADES_PER_ADDRESS)
  private prunedAt = 0

  constructor(private readonly core: HubCore) {}

  /**
   * 'busy' when too many sockets are still unauthenticated (hub-wide or from this address; the caller
   * answers 503), 'rate_limited' when this address opens sockets too fast (429). Loopback clients (this
   * machine, or a proxy that does not pass the client address) only count against the hub-wide cap.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ip: string): UpgradeOutcome {
    const now = this.core.now()
    if (now - this.prunedAt > 60_000) {
      this.prunedAt = now
      this.attempts.prune(now)
    }
    const key = addressKey(ip)
    const local = isLoopbackAddress(ip)
    if (!local && !this.attempts.take(key, now).ok) return 'rate_limited'
    let unauthenticated = 0
    let fromAddress = 0
    for (const s of this.sessions) {
      if (!s.unauthenticated) continue
      unauthenticated++
      if (s.addressKey === key) fromAddress++
    }
    if (unauthenticated >= MAX_UNAUTHENTICATED) return 'busy'
    if (!local && fromAddress >= MAX_UNAUTHENTICATED_PER_ADDRESS) return 'busy'
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new DeviceSession(ws, socket, this.core, ip, () => this.sessions.delete(session))
      this.sessions.add(session)
    })
    return 'ok'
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
  readonly addressKey: string
  private state: State = 'challenge'
  /** This socket completed the handshake once (its late acks still count after a close). */
  private authedOnce = false
  private readonly nonce = randomToken(24)
  private readonly bucket: TokenBucket
  private timer: NodeJS.Timeout | undefined
  private stopCounting: (() => void) | undefined

  constructor(
    private readonly ws: WebSocket,
    socket: Duplex,
    private readonly core: HubCore,
    readonly remoteAddress: string,
    private readonly onGone: () => void,
  ) {
    const now = core.now()
    this.lastFrameAt = now
    this.addressKey = addressKey(remoteAddress)
    this.bucket = new TokenBucket(200, 50, now)
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary))
    ws.on('close', () => this.onSocketClosed())
    ws.on('error', (e) => core.log.debug('device socket error', { error: e.message }))
    // The socket's maxPayload is sized for authenticated machines; before the handshake a client may not
    // make the hub buffer more than a small auth frame.
    let received = 0
    const onData = (chunk: Buffer) => {
      received += chunk.length
      if (received > PRE_AUTH_MAX_BYTES && this.state === 'challenge') {
        core.log.debug('dropping a device socket that sent too much before authenticating')
        this.terminate()
      }
    }
    socket.on('data', onData)
    this.stopCounting = () => socket.off('data', onData)
    const hubId = core.identity.id
    const hubSig = signBytes(core.identity.privateKey, handshakePayload.challenge(hubId, this.nonce, now))
    this.send({ t: 'challenge', nonce: this.nonce, hubId, ts: now, hubSig })
    this.timer = setTimeout(() => {
      if (this.state === 'challenge') this.close(CLOSE.timeout, 'authentication timeout')
    }, core.authTimeoutMs)
    this.timer.unref()
  }

  get unauthenticated(): boolean {
    return this.state === 'challenge'
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount
  }

  send(frame: HubToDeviceFrame): void {
    if (this.ws.readyState !== WebSocket.OPEN) return
    if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.core.log.warn('device is not reading its socket; disconnecting', { deviceId: this.deviceId })
      this.close(CLOSE.timeout, 'too slow')
      return
    }
    const text = JSON.stringify(this.sign(frame))
    // Never send what the machine's link would refuse (it would drop the connection).
    if (text.length > LIMITS.DEVICE_FRAME_MAX / 3 && Buffer.byteLength(text) > LIMITS.DEVICE_FRAME_MAX) {
      this.core.log.error('a frame for a device is too large; not sent', { t: frame.t, bytes: text.length })
      if (frame.t === 'ok') {
        this.send({
          t: 'error',
          reqId: frame.reqId,
          code: 'too_large',
          message: 'the answer is too large to send to this machine',
        })
      }
      return
    }
    this.ws.send(text)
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

  private terminate(): void {
    if (this.state !== 'closed') this.leave()
    this.ws.terminate()
  }

  promote(): void {
    if (this.state !== 'pending') return
    if (this.timer) clearTimeout(this.timer)
    this.core.directory.removePending(this)
    this.state = 'authed'
    this.authedOnce = true
    this.lastFrameAt = this.core.now()
    this.core.directory.deviceConnected(this)
  }

  private leave(): void {
    const was = this.state
    this.state = 'closed'
    this.stopCounting?.()
    this.stopCounting = undefined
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
    if (this.state === 'closed') {
      this.lateAck(data, isBinary)
      return
    }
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

  /**
   * Acks that arrive after the hub closed this socket (for example while it was being cut off) still
   * settle deliveries; otherwise the next connection gets the same messages again.
   */
  private lateAck(data: RawData, isBinary: boolean): void {
    if (!this.authedOnce || isBinary) return
    try {
      const raw: unknown = JSON.parse(rawToString(data))
      const parsed = DeviceToHubFrameSchema.safeParse(raw)
      if (parsed.success && parsed.data.t === 'msg.ack' && !this.core.closed && !this.core.db.isClosed) {
        this.core.messaging.ack(this.deviceId, parsed.data.ids, this.core.now())
      }
    } catch (e) {
      this.core.log.debug('late ack failed', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  private onAuth(frame: DeviceToHubFrame): void {
    if (frame.t !== 'auth') {
      this.reply(undefined, new OfficematesError('bad_request', 'authenticate first'))
      this.close(CLOSE.badRequest, 'authenticate first')
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.stopCounting?.()
    this.stopCounting = undefined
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
    this.authedOnce = true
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
