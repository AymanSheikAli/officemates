import type { KeyObject } from 'node:crypto'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { handshakePayload, SIGNED_DEVICE_FRAMES, signBytes, signedFramePayload, verifyBytes } from './crypto'
import { type ErrorCode, errorMessage, OfficematesError } from './errors'
import { LIMITS } from './limits'
import { type Logger, silentLogger } from './log'
import {
  type DeviceToHubFrame,
  type HubToDeviceFrame,
  HubToDeviceFrameSchema,
  type LocalPolicy,
  LocalPolicySchema,
  WS_PATHS,
} from './protocol'
import { cleanLine } from './text'

/**
 * Device side of the hub protocol: signed handshake (with hub key pinning), request/response
 * correlation, heartbeat and reconnect with backoff. Used by the daemon and by demo devices.
 */

/** Why a device refuses what answers at the address of its hub. A person reads these. */
export const OTHER_OFFICE = 'a different office answers at this address'
export const UNPROVEN_OFFICE = 'the office could not prove that it is the one this computer joined'

export interface DeviceLinkOptions {
  hubUrl: string
  deviceId: string
  privateKey: KeyObject
  /** Pinned at pairing time. A different hub key aborts the connection. */
  hubPublicKey: string
  hubId: string
  version: string
  hostname: string
  platform: string
  /**
   * The machine's own safety settings, sent with every auth so the office can show them. Display only:
   * the machine enforces them itself and never takes them from the hub.
   */
  localPolicy?: () => LocalPolicy
  logger?: Logger
  reconnect?: boolean
}

type WelcomeFrame = Extract<HubToDeviceFrame, { t: 'welcome' }>
type PushFrame = Exclude<HubToDeviceFrame, { t: 'ok' | 'error' | 'challenge' | 'welcome' | 'pong' }>
type FrameWithoutReq = DistributiveOmit<Exclude<DeviceToHubFrame, { t: 'auth' }>, 'reqId'>
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface DeviceLinkEvents {
  welcome: [WelcomeFrame]
  frame: [PushFrame]
  connected: []
  disconnected: [string]
  /** Unrecoverable: revoked device, unknown device, hub key mismatch. Reconnects stop. */
  fatal: [OfficematesError]
  /** Device is paired but still waiting for operator approval. Reconnects continue slowly. */
  pending: []
}

interface PendingReq {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

const FATAL_CODES = new Set(['unauthorized', 'revoked', 'hub_key_mismatch'])

export function toWsUrl(hubUrl: string, path: string): string {
  const u = new URL(hubUrl)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  u.pathname = path
  u.search = ''
  u.hash = ''
  return u.toString()
}

export class DeviceLink extends EventEmitter<DeviceLinkEvents> {
  private ws: WebSocket | undefined
  private authed = false
  /** Nonce of the hub challenge this socket verified (signed by the pinned key); undefined until then. */
  private verifiedNonce: string | undefined
  /** Newest signed policy/control timestamp: an older one is a replay. */
  private lastControlTs = 0
  private lastPolicyTs = 0
  private stopped = true
  private attempt = 0
  private reqSeq = 0
  private readonly pending = new Map<string, PendingReq>()
  private reconnectTimer: NodeJS.Timeout | undefined
  private heartbeatTimer: NodeJS.Timeout | undefined
  private lastFrameAt = 0
  private readonly log: Logger

  constructor(private readonly opts: DeviceLinkOptions) {
    super()
    this.log = opts.logger ?? silentLogger
  }

  get connected(): boolean {
    return this.authed && this.ws?.readyState === WebSocket.OPEN
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.connect()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.stopHeartbeat()
    this.failPending(new OfficematesError('unavailable', 'link stopped'))
    const ws = this.ws
    this.ws = undefined
    this.authed = false
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.close(1000, 'bye')
        setTimeout(() => {
          ws.terminate()
          resolve()
        }, 1000).unref()
      })
    }
  }

  /** Fire-and-forget. Dropped when disconnected (callers resend state after reconnect). */
  send(frame: FrameWithoutReq): boolean {
    if (!this.connected || !this.ws) return false
    this.ws.send(JSON.stringify(frame))
    return true
  }

  /** Sends a frame with a reqId and resolves with the hub's `ok.data`, or rejects with OfficematesError. */
  request<T = unknown>(frame: FrameWithoutReq, timeoutMs = 10_000): Promise<T> {
    if (!this.connected || !this.ws) {
      return Promise.reject(new OfficematesError('unavailable', 'not connected to the hub'))
    }
    const reqId = `r${++this.reqSeq}`
    const ws = this.ws
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new OfficematesError('timeout', `hub did not answer ${frame.t} in time`))
      }, timeoutMs)
      this.pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer })
      ws.send(JSON.stringify({ ...frame, reqId }))
    })
  }

  private connect(): void {
    if (this.stopped) return
    const url = toWsUrl(this.opts.hubUrl, WS_PATHS.device)
    const ws = new WebSocket(url, {
      maxPayload: LIMITS.DEVICE_FRAME_MAX,
      perMessageDeflate: false,
      handshakeTimeout: 10_000,
    })
    this.ws = ws
    this.authed = false
    this.verifiedNonce = undefined
    ws.on('message', (data) => this.onRaw(ws, data.toString()))
    ws.on('close', (code, reason) => this.onClose(ws, code, reason.toString()))
    ws.on('error', (err) => this.log.debug('hub socket error', { error: err.message }))
  }

  private onRaw(ws: WebSocket, raw: string): void {
    if (ws !== this.ws) return
    this.lastFrameAt = Date.now()
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.log.warn('hub sent invalid JSON')
      return
    }
    const result = HubToDeviceFrameSchema.safeParse(parsed)
    if (!result.success) {
      this.log.warn('hub sent an invalid frame', { issue: result.error.issues[0]?.message })
      return
    }
    const frame = result.data
    if (SIGNED_DEVICE_FRAMES.has(frame.t) && !this.verifySigned(parsed as Record<string, unknown>)) {
      if (frame.t === 'welcome') {
        this.fatal(new OfficematesError('forbidden', UNPROVEN_OFFICE))
        return
      }
      this.log.error('SECURITY: dropped a hub frame without a valid hub signature', { t: frame.t })
      return
    }
    switch (frame.t) {
      case 'challenge':
        this.onChallenge(ws, frame)
        return
      case 'welcome': {
        // Only after this socket verified the pinned hub's challenge, and only for that same hub.
        if (frame.hub.id !== this.opts.hubId || frame.hub.publicKey !== this.opts.hubPublicKey) {
          this.fatal(new OfficematesError('forbidden', OTHER_OFFICE))
          return
        }
        this.authed = true
        this.attempt = 0
        this.startHeartbeat()
        this.emit('welcome', frame)
        this.emit('connected')
        return
      }
      case 'ok': {
        const p = this.pending.get(frame.reqId)
        if (p) {
          this.pending.delete(frame.reqId)
          clearTimeout(p.timer)
          p.resolve(frame.data)
        }
        return
      }
      case 'error': {
        if (frame.reqId) {
          const p = this.pending.get(frame.reqId)
          if (p) {
            this.pending.delete(frame.reqId)
            clearTimeout(p.timer)
            p.reject(
              new OfficematesError(asCode(frame.code), frame.message, {
                retryAfterMs: frame.retryAfterMs,
              }),
            )
          }
          return
        }
        if (!this.authed) {
          if (frame.code === 'pending') {
            this.emit('pending')
            return
          }
          if (FATAL_CODES.has(frame.code)) {
            this.fatal(new OfficematesError(asCode(frame.code), frame.message))
            return
          }
        }
        this.log.warn('hub error', { code: frame.code, message: frame.message })
        return
      }
      case 'pong':
        return
      default:
        if (!this.authed) {
          this.log.warn('hub frame before the handshake finished; ignoring it', { t: frame.t })
          return
        }
        if (frame.t === 'control' || frame.t === 'policy') {
          // Signed, but possibly old: never let a replayed resume or policy undo a newer one.
          const ts = frame.ts ?? 0
          const last = frame.t === 'control' ? this.lastControlTs : this.lastPolicyTs
          if (ts < last || Math.abs(Date.now() - ts) > LIMITS.CLOCK_SKEW_MS) {
            this.log.warn('dropped a stale or replayed hub frame', { t: frame.t })
            return
          }
          if (frame.t === 'control') this.lastControlTs = ts
          else this.lastPolicyTs = ts
        }
        this.emit('frame', frame)
    }
  }

  /** Hub signature over the frame for this device (welcome: for this handshake's verified nonce). */
  private verifySigned(raw: Record<string, unknown>): boolean {
    if (raw.t === 'welcome' && this.verifiedNonce === undefined) return false
    if (raw.t !== 'welcome' && !this.authed) return false
    const sig = raw.sig
    if (typeof sig !== 'string') return false
    let payload: string
    try {
      payload = signedFramePayload(
        this.opts.deviceId,
        raw,
        raw.t === 'welcome' ? this.verifiedNonce : undefined,
      )
    } catch {
      return false
    }
    return verifyBytes(this.opts.hubPublicKey, payload, sig)
  }

  private onChallenge(ws: WebSocket, frame: Extract<HubToDeviceFrame, { t: 'challenge' }>): void {
    const { hubId, hubPublicKey } = this.opts
    if (frame.hubId !== hubId) {
      this.fatal(new OfficematesError('forbidden', OTHER_OFFICE))
      return
    }
    const okSig = verifyBytes(
      hubPublicKey,
      handshakePayload.challenge(hubId, frame.nonce, frame.ts),
      frame.hubSig,
    )
    if (!okSig) {
      this.fatal(new OfficematesError('forbidden', UNPROVEN_OFFICE))
      return
    }
    if (Math.abs(Date.now() - frame.ts) > LIMITS.CLOCK_SKEW_MS) {
      this.log.warn('clock skew with hub exceeds the limit; authentication may fail')
    }
    this.verifiedNonce = frame.nonce
    const ts = Date.now()
    const sig = signBytes(this.opts.privateKey, handshakePayload.auth(hubId, frame.nonce, ts))
    const auth: Extract<DeviceToHubFrame, { t: 'auth' }> = {
      t: 'auth',
      deviceId: this.opts.deviceId,
      ts,
      sig,
      version: cleanLine(this.opts.version, 40),
      hostname: cleanLine(this.opts.hostname, 255),
      platform: cleanLine(this.opts.platform, 40),
    }
    const localPolicy = this.localPolicy()
    if (localPolicy) auth.localPolicy = localPolicy
    ws.send(JSON.stringify(auth))
  }

  /** The settings to report, or undefined when there are none or they do not fit the protocol. */
  private localPolicy(): LocalPolicy | undefined {
    if (!this.opts.localPolicy) return undefined
    try {
      const parsed = LocalPolicySchema.safeParse(this.opts.localPolicy())
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }

  private onClose(ws: WebSocket, code: number, reason: string): void {
    if (ws !== this.ws) return
    const wasAuthed = this.authed
    this.authed = false
    this.stopHeartbeat()
    this.failPending(new OfficematesError('unavailable', 'connection to the hub closed'))
    if (wasAuthed) this.emit('disconnected', reason || String(code))
    // Reconnecting would only fetch the same frame again; say why instead of retrying in silence.
    if (code === 1009) this.log.warn('the hub sent a frame larger than this machine accepts', { code })
    if (code === 4403 || code === 4401) {
      // Revoked/unknown devices get a fatal error frame first; if not, treat the close code as fatal.
      if (!this.stopped) this.fatal(new OfficematesError('unauthorized', reason || 'rejected by the hub'))
      return
    }
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.opts.reconnect === false) return
    this.attempt++
    const base = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt - 1, 5))
    const delay = Math.round(base * (0.7 + Math.random() * 0.6))
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
    this.reconnectTimer.unref?.()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.lastFrameAt = Date.now()
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      if (Date.now() - this.lastFrameAt > LIMITS.HEARTBEAT_TIMEOUT_MS) {
        this.log.warn('hub heartbeat timeout; reconnecting')
        ws.terminate()
        return
      }
      ws.send(JSON.stringify({ t: 'ping' }))
    }, LIMITS.HEARTBEAT_MS)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
  }

  private failPending(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
      this.pending.delete(id)
    }
  }

  private fatal(err: OfficematesError): void {
    this.log.error('hub connection rejected', { code: err.code, message: errorMessage(err) })
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.ws?.close(1000)
    this.emit('fatal', err)
  }
}

const KNOWN_CODES: readonly ErrorCode[] = [
  'bad_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'too_large',
  'expired',
  'pending',
  'revoked',
  'paused',
  'unavailable',
  'timeout',
  'internal',
]
function asCode(code: string): ErrorCode {
  return (KNOWN_CODES as readonly string[]).includes(code) ? (code as ErrorCode) : 'internal'
}
