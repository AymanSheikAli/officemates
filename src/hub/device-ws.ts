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
import { RecentKeys, SlidingWindowLimiter, TokenBucket } from './ratelimit'

// The pre-auth limits (challenge slots, attempts per address and hub-wide) are in HubCore.limits. When
// the challenge slots are all taken, the oldest socket gives way to a new connection: an honest machine
// answers the challenge within one round trip, so holding slots only works for someone who opens sockets
// faster than that, and the per-address and hub-wide attempt budgets stop that.

/** How long an address counts as one an approved machine uses, and how many such addresses are kept. */
const KNOWN_ADDRESS_TTL_MS = 30 * 24 * 60 * 60_000
const KNOWN_ADDRESSES_MAX = 4096
/**
 * Bytes a socket may send before it authenticated. The auth frame is well under 3 KB; anything bigger
 * would only make the hub buffer and parse more for an anonymous client.
 */
const PRE_AUTH_MAX_BYTES = 8 * 1024
/** A machine that stops reading its socket is cut off instead of growing our memory. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024
/** Frames per socket: a burst, then a steady rate. Every frame counts, binary and control frames too. */
const FRAME_BURST = 200
const FRAME_PER_SECOND = 50
/** Frames a socket may send past its budget, unanswered, before the hub closes it. */
const OVER_BUDGET_MAX = FRAME_BURST
/** Malformed frames an authenticated socket may send (each answered with an error): a burst, then 1 per 6 s. */
const PROTOCOL_ERROR_BURST = 10
const PROTOCOL_ERRORS_PER_SECOND = 1 / 6
/** Time a closing socket gets to take our close frame before it is cut. */
const CLOSE_GRACE_MS = 2000
const ABUSE_CLOSE_GRACE_MS = 500
/** Pre-auth pressure is written to the audit log at most this often. */
const PRESSURE_AUDIT_EVERY_MS = 10 * 60_000
/** Handshake timeouts alone are written once there are this many in one period. */
const PRESSURE_TIMEOUTS_MIN = 20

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

interface PreAuthPressure {
  since: number
  rateLimited: number
  busy: number
  evicted: number
  timedOut: number
  aborted: number
}

const noPressure = (since: number): PreAuthPressure => ({
  since,
  rateLimited: 0,
  busy: 0,
  evicted: 0,
  timedOut: 0,
  aborted: 0,
})

/** What a session tells the socket registry about itself. */
interface SessionOwner {
  /** The session left the challenge (authenticated, pending, or gone). */
  released(session: DeviceSession): void
  /** An approved machine finished the handshake on this session. */
  authenticated(session: DeviceSession): void
  /** Something about the challenge phase went wrong (counted for the pressure summary). */
  pressure(kind: 'timedOut' | 'aborted'): void
  gone(session: DeviceSession): void
}

export class DeviceSockets implements SessionOwner {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: LIMITS.FRAME_MAX,
    perMessageDeflate: false,
    // Pings are frames like any other: counted, and answered only within the socket's budget.
    autoPong: false,
  })
  private readonly sessions = new Set<DeviceSession>()
  /** Challenge-phase sockets in arrival order (oldest first), split by whether the address is known. */
  private readonly strangers = new Set<DeviceSession>()
  private readonly familiar = new Set<DeviceSession>()
  private readonly perAddress = new Map<string, number>()
  private readonly attempts = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }])
  /** Hub-wide attempt budget for strangers (a token bucket sized by the current limits). */
  private hubTokens = -1
  private hubTokensAt = 0
  /** Addresses approved machines connected from (address keys, never loopback). */
  private readonly known = new RecentKeys(KNOWN_ADDRESS_TTL_MS, KNOWN_ADDRESSES_MAX)
  private pressureState: PreAuthPressure
  private pressureAuditAt = 0
  private prunedAt = 0

  constructor(private readonly core: HubCore) {
    const now = core.now()
    this.pressureState = noPressure(now)
    core.addHousekeeper((t) => this.flushPressure(t))
    try {
      for (const r of core.db.recentDeviceAddresses(now - KNOWN_ADDRESS_TTL_MS))
        this.known.add(r.address, r.at)
    } catch (e) {
      core.log.warn('could not read the addresses machines connect from', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  /** Sockets in the challenge right now. */
  get unauthenticatedCount(): number {
    return this.strangers.size + this.familiar.size
  }

  /**
   * 'busy' when this address already holds its share of challenge sockets, or strangers open sockets
   * faster than the hub-wide budget (the caller answers 503); 'rate_limited' when this address opens
   * sockets too fast (429). Loopback clients (this machine, or a proxy that does not pass the client
   * address) skip the per-address limits and count as strangers.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ip: string): UpgradeOutcome {
    const now = this.core.now()
    const limits = this.core.limits
    this.maybePrune(now)
    const key = addressKey(ip)
    const local = isLoopbackAddress(ip)
    const familiar = !local && this.known.has(key, now)
    const perMinute = [{ windowMs: 60_000, max: limits.deviceUpgradesPerAddressPerMinute }]
    if (!local && !this.attempts.take(key, now, perMinute).ok) {
      this.notePressure('rateLimited', now)
      return 'rate_limited'
    }
    if (!local && (this.perAddress.get(key) ?? 0) >= limits.preAuthPerAddress) {
      this.notePressure('busy', now)
      return 'busy'
    }
    if (!familiar && !this.takeHubAttempt(now)) {
      this.notePressure('busy', now)
      return 'busy'
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const pool = familiar ? this.familiar : this.strangers
      const cap = Math.max(1, familiar ? limits.preAuthKnownSlots : limits.preAuthSlots)
      while (pool.size >= cap) {
        const oldest = pool.values().next().value as DeviceSession
        // Released first, so the loop always makes progress; the session's own release is then a no-op.
        this.released(oldest)
        this.notePressure('evicted', now)
        oldest.evict()
      }
      const session = new DeviceSession(ws, socket, this.core, ip, this)
      this.sessions.add(session)
      pool.add(session)
      this.perAddress.set(key, (this.perAddress.get(key) ?? 0) + 1)
      session.start()
    })
    return 'ok'
  }

  /** One token of the strangers' hub-wide attempt budget (sized by the current limits). */
  private takeHubAttempt(now: number): boolean {
    const { deviceUpgradesHubBurst: burst, deviceUpgradesHubPerSecond: rate } = this.core.limits
    if (this.hubTokens < 0) {
      this.hubTokens = burst
      this.hubTokensAt = now
    }
    const elapsed = Math.max(0, now - this.hubTokensAt)
    this.hubTokens = Math.min(burst, this.hubTokens + (elapsed / 1000) * rate)
    this.hubTokensAt = now
    if (this.hubTokens < 1) return false
    this.hubTokens -= 1
    return true
  }

  released(session: DeviceSession): void {
    if (!this.strangers.delete(session) && !this.familiar.delete(session)) return
    const n = (this.perAddress.get(session.addressKey) ?? 1) - 1
    if (n <= 0) this.perAddress.delete(session.addressKey)
    else this.perAddress.set(session.addressKey, n)
  }

  authenticated(session: DeviceSession): void {
    if (isLoopbackAddress(session.remoteAddress)) return
    const now = this.core.now()
    this.known.add(session.addressKey, now)
    try {
      this.core.db.setDeviceAddress(session.deviceId, session.addressKey, now)
    } catch (e) {
      this.core.log.debug('could not record the address of a machine', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  pressure(kind: 'timedOut' | 'aborted'): void {
    this.notePressure(kind, this.core.now())
  }

  gone(session: DeviceSession): void {
    this.released(session)
    this.sessions.delete(session)
  }

  /** Counts a refusal; writes a summary to the audit log (and tells operators) at most every 10 minutes. */
  private notePressure(kind: keyof Omit<PreAuthPressure, 'since'>, now: number): void {
    this.pressureState[kind]++
    this.flushPressure(now)
  }

  /** Housekeeping and tests: writes the pending summary when it is due. */
  flushPressure(now: number, force = false): void {
    const p = this.pressureState
    const refused = p.rateLimited + p.busy + p.evicted + p.aborted
    if (refused === 0 && p.timedOut < PRESSURE_TIMEOUTS_MIN && !(force && p.timedOut > 0)) return
    if (!force && now - this.pressureAuditAt < PRESSURE_AUDIT_EVERY_MS) return
    if (this.core.db.isClosed) return
    this.pressureAuditAt = now
    this.pressureState = noPressure(now)
    const detail = {
      since: p.since,
      refusedRateLimited: p.rateLimited,
      refusedBusy: p.busy,
      evicted: p.evicted,
      closedForAbuse: p.aborted,
      timedOut: p.timedOut,
      note: 'unauthenticated device connections the hub refused or cut off',
    }
    this.core.audit('hub', 'device.preauth_pressure', null, detail)
    this.core.log.warn('unauthenticated device connections are being refused or cut off', detail)
    if (refused > 0) {
      this.core.toast(
        'warn',
        `The office turned away ${refused} connections that did not say who they are. If one of your computers cannot connect, look in Settings, then Activity.`,
      )
    }
  }

  private maybePrune(now: number): void {
    if (now - this.prunedAt <= 60_000) return
    this.prunedAt = now
    this.attempts.prune(now)
    this.known.prune(now)
  }

  closeAll(): void {
    try {
      this.flushPressure(this.core.now(), true)
    } catch {
      // Shutting down; the log line is best effort.
    }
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
  /** Closed for breaking the protocol: nothing it sends afterwards is looked at. */
  private abusive = false
  private readonly nonce = randomToken(24)
  private readonly bucket: TokenBucket
  private readonly errorBudget: TokenBucket
  /** Frames dropped since the socket last had budget. */
  private overBudget = 0
  private preAuthFrames = 0
  private timer: NodeJS.Timeout | undefined
  private stopCounting: (() => void) | undefined

  constructor(
    private readonly ws: WebSocket,
    private readonly socket: Duplex,
    private readonly core: HubCore,
    readonly remoteAddress: string,
    private readonly owner: SessionOwner,
  ) {
    const now = core.now()
    this.lastFrameAt = now
    this.addressKey = addressKey(remoteAddress)
    this.bucket = new TokenBucket(FRAME_BURST, FRAME_PER_SECOND, now)
    this.errorBudget = new TokenBucket(PROTOCOL_ERROR_BURST, PROTOCOL_ERRORS_PER_SECOND, now)
  }

  /** Wires the socket up and sends the challenge. */
  start(): void {
    const ws = this.ws
    const core = this.core
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary))
    ws.on('ping', () => this.onControl(true))
    ws.on('pong', () => this.onControl(false))
    ws.on('close', () => this.onSocketClosed())
    ws.on('error', (e) => core.log.debug('device socket error', { error: e.message }))
    // The socket's maxPayload is sized for authenticated machines; before the handshake a client may not
    // make the hub buffer more than a small auth frame.
    let received = 0
    const onData = (chunk: Buffer) => {
      received += chunk.length
      if (received > PRE_AUTH_MAX_BYTES && this.state === 'challenge') {
        core.log.debug('dropping a device socket that sent too much before authenticating')
        this.owner.pressure('aborted')
        this.abusive = true
        this.terminate()
      }
    }
    this.socket.on('data', onData)
    this.stopCounting = () => this.socket.off('data', onData)
    const now = core.now()
    const hubId = core.identity.id
    const hubSig = signBytes(core.identity.privateKey, handshakePayload.challenge(hubId, this.nonce, now))
    this.send({ t: 'challenge', nonce: this.nonce, hubId, ts: now, hubSig })
    this.timer = setTimeout(() => {
      if (this.state !== 'challenge') return
      this.owner.pressure('timedOut')
      this.close(CLOSE.timeout, 'authentication timeout')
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
          message: 'the answer is too large to send to this computer',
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
  close(code: number, reason: string, graceMs = CLOSE_GRACE_MS): void {
    if (this.state === 'closed') return
    this.leave()
    try {
      this.ws.close(code, reason)
    } catch {
      this.ws.terminate()
    }
    setTimeout(() => this.ws.terminate(), graceMs).unref()
  }

  /** Makes room for a newer connection while still in the challenge. */
  evict(): void {
    this.close(CLOSE.busy, 'hub busy, try again')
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
    this.owner.authenticated(this)
    this.core.directory.deviceConnected(this)
  }

  private leave(): void {
    const was = this.state
    this.state = 'closed'
    this.stopCounting?.()
    this.stopCounting = undefined
    if (this.timer) clearTimeout(this.timer)
    if (was === 'challenge') this.owner.released(this)
    if (was === 'authed') this.core.directory.deviceDisconnected(this)
    if (was === 'pending') this.core.directory.removePending(this)
    this.owner.gone(this)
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

  /**
   * Ends a socket that broke the protocol: one error frame, close 4400, and nothing more read from it.
   * Answering every bad frame instead would let one client make the hub do work per frame.
   */
  private abuse(message: string, reqId?: string): void {
    if (this.state === 'closed') return
    if (this.state === 'challenge') this.owner.pressure('aborted')
    this.reply(reqId, new OfficematesError('bad_request', message))
    this.abusive = true
    this.close(CLOSE.badRequest, message.slice(0, 100), ABUSE_CLOSE_GRACE_MS)
    try {
      this.ws.pause()
    } catch {
      // Already closed.
    }
  }

  /**
   * Every frame is counted before anything else is done with it. Before the handshake a socket sends one
   * frame, its auth; anything else ends it.
   */
  private admit(now: number): boolean {
    if (this.state === 'challenge' && ++this.preAuthFrames > 1) {
      this.abuse('only the auth frame is accepted before authenticating')
      return false
    }
    if (this.bucket.take(now)) {
      this.overBudget = 0
      return true
    }
    if (++this.overBudget === 1) {
      this.reply(undefined, new OfficematesError('rate_limited', 'too many frames', { retryAfterMs: 1000 }))
    } else if (this.overBudget > OVER_BUDGET_MAX) {
      this.abuse('too many frames')
    }
    return false
  }

  /** A malformed frame: answered while the socket's error budget lasts, then the socket is closed. */
  private protocolError(message: string, reqId: string | undefined, now: number): void {
    if (this.state === 'challenge' || !this.errorBudget.take(now)) {
      this.abuse(message, reqId)
      return
    }
    this.reply(reqId, new OfficematesError('bad_request', message))
  }

  private onControl(isPing: boolean): void {
    if (this.state === 'closed') return
    const now = this.core.now()
    if (!this.admit(now)) return
    if (this.state === 'challenge') {
      this.abuse('authenticate first')
      return
    }
    this.lastFrameAt = now
    if (isPing && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.pong()
      } catch {
        // Socket closing.
      }
    }
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.state === 'closed') {
      this.lateAck(data, isBinary)
      return
    }
    const now = this.core.now()
    try {
      if (!this.admit(now)) return
      this.lastFrameAt = now
      if (isBinary) {
        // Machines speak JSON text frames only; a binary frame is not a mistake an honest client makes.
        this.abuse('binary frames are not supported')
        return
      }
      let raw: unknown
      try {
        raw = JSON.parse(rawToString(data))
      } catch {
        this.protocolError('invalid JSON', undefined, now)
        return
      }
      const reqId = extractReqId(raw)
      const parsed = DeviceToHubFrameSchema.safeParse(raw)
      if (!parsed.success) {
        this.protocolError(`invalid frame: ${describeZodError(parsed.error)}`, reqId, now)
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
   * settle deliveries; otherwise the next connection gets the same messages again. Only for sockets that
   * authenticated and were not closed for abuse, and only frames that can be acks.
   */
  private lateAck(data: RawData, isBinary: boolean): void {
    if (!this.authedOnce || this.abusive || isBinary) return
    try {
      const text = rawToString(data)
      if (text.length > LIMITS.FRAME_MAX || !text.includes('"msg.ack"')) return
      const raw: unknown = JSON.parse(text)
      const parsed = DeviceToHubFrameSchema.safeParse(raw)
      if (parsed.success && parsed.data.t === 'msg.ack' && !this.core.closed && !this.core.db.isClosed) {
        this.core.delivery.ack(this.deviceId, parsed.data.ids, this.core.now())
      }
    } catch (e) {
      this.core.log.debug('late ack failed', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  private onAuth(frame: DeviceToHubFrame): void {
    if (frame.t !== 'auth') {
      this.abuse('authenticate first')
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
    this.info = {
      version: frame.version,
      hostname: frame.hostname,
      platform: frame.platform,
      ...(frame.localPolicy ? { localPolicy: frame.localPolicy } : {}),
    }
    this.owner.released(this)
    if (outcome.kind === 'pending') {
      this.state = 'pending'
      this.send({
        t: 'error',
        code: 'pending',
        message: 'this computer waits until somebody lets it in',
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
    this.owner.authenticated(this)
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
