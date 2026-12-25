import type { KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { type HubHandle, type StartHubOptions, startHub } from '../../src/hub'
import type { HubCore } from '../../src/hub/core'
import {
  deviceIdFor,
  generateKeyPair,
  handshakePayload,
  loadPrivateKey,
  signBytes,
  signObject,
} from '../../src/shared/crypto'
import { DeviceLink } from '../../src/shared/device-link'
import { newAgentId, newMessageId } from '../../src/shared/ids'
import { type Logger, silentLogger } from '../../src/shared/log'
import { type PairResponse, pairDevice } from '../../src/shared/pair-client'
import {
  type AgentInfo,
  type AgentUpsert,
  type Envelope,
  type HubToDeviceFrame,
  type HubToUiFrame,
  HubToUiFrameSchema,
  type LocalPolicy,
  type MessageType,
  NO_PAGE_KEY,
  PAGE_KEY_HEADER,
  type Target,
  UI_PROTOCOL,
  type UiToHubFrame,
  type UnsignedEnvelope,
} from '../../src/shared/protocol'
import { CHAT_VERSION } from '../../src/shared/version'

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Polls until fn returns a non-undefined value. */
export async function waitFor<T>(
  fn: () => T | undefined | false,
  timeoutMs = 3000,
  what = 'condition',
): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = fn()
    if (v !== undefined && v !== false) return v
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

export interface TestHub {
  handle: HubHandle
  core: HubCore
  dataDir: string
  url: string
  /** A fresh one-time sign-in token (each works once). */
  loginToken(): string
  /** Stops the hub, keeps the data dir. */
  close(): Promise<void>
  /** Stops the hub and removes the data dir. */
  stop(): Promise<void>
}

export function tempDir(prefix = 'om-hub-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export async function startTestHub(opts: Partial<StartHubOptions> = {}): Promise<TestHub> {
  const dataDir = opts.dataDir ?? tempDir()
  const handle = await startHub({
    port: 0,
    host: '127.0.0.1',
    logger: silentLogger,
    webDir: join(dataDir, 'no-web-build'),
    ...opts,
    dataDir,
  })
  return {
    handle,
    core: handle.core as HubCore,
    dataDir,
    url: handle.url,
    loginToken: () => handle.createLoginLink().token,
    close: () => handle.close(),
    async stop() {
      await handle.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

// ---------- devices ----------

type Waiter<T> = { pred: (f: T) => boolean; resolve: (f: T) => void }

export class FrameLog<T> {
  readonly items: T[] = []
  private readonly waiters = new Set<Waiter<T>>()

  push(item: T): void {
    this.items.push(item)
    for (const w of [...this.waiters]) {
      if (w.pred(item)) {
        this.waiters.delete(w)
        w.resolve(item)
      }
    }
  }

  clear(): void {
    this.items.length = 0
  }

  find(pred: (f: T) => boolean): T | undefined {
    return this.items.find(pred)
  }

  wait(pred: (f: T) => boolean, timeoutMs = 3000, what = 'frame'): Promise<T> {
    const existing = this.items.find(pred)
    if (existing) return Promise.resolve(existing)
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = {
        pred,
        resolve: (f) => {
          clearTimeout(timer)
          resolve(f)
        },
      }
      const timer = setTimeout(() => {
        this.waiters.delete(waiter)
        reject(new Error(`timed out waiting for ${what}`))
      }, timeoutMs)
      this.waiters.add(waiter)
    })
  }
}

export type DeliverFrame = Extract<HubToDeviceFrame, { t: 'msg.deliver' }>
export type WelcomeFrame = Extract<HubToDeviceFrame, { t: 'welcome' }>

export class TestDevice {
  readonly key: KeyObject
  readonly publicKey: string
  readonly deviceId: string
  link: DeviceLink | undefined
  readonly frames = new FrameLog<HubToDeviceFrame>()
  welcome: WelcomeFrame | undefined
  fatal: Error | undefined
  pendingSeen = 0
  /** Frames the link refused as invalid (would mean the hub broke the protocol). */
  readonly invalidFrames: string[] = []

  constructor(
    readonly hub: TestHub,
    readonly name: string,
    /** What the machine says it runs; the hub speaks the protocol of 0.1 to older ones. */
    readonly version: string = CHAT_VERSION,
  ) {
    const kp = generateKeyPair()
    this.key = loadPrivateKey(kp.privateKeyPem)
    this.publicKey = kp.publicKey
    this.deviceId = deviceIdFor(kp.publicKey)
  }

  static async paired(hub: TestHub, name: string, autoApprove = true): Promise<TestDevice> {
    const dev = new TestDevice(hub, name)
    await dev.pair(autoApprove)
    return dev
  }

  static async online(hub: TestHub, name: string, version?: string): Promise<TestDevice> {
    const dev = new TestDevice(hub, name, version)
    await dev.pair()
    await dev.connect()
    return dev
  }

  pair(autoApprove = true, code?: string): Promise<PairResponse> {
    const invite = code ?? this.hub.handle.createInvite({ autoApprove }).display
    return pairDevice({
      hubUrl: this.hub.url,
      code: invite,
      publicKey: this.publicKey,
      name: this.name,
      hostname: `${this.name}.local`,
      platform: 'darwin',
      version: this.version,
    })
  }

  private logger(): Logger {
    const record = (msg: string, data?: Record<string, unknown>) => {
      if (msg.includes('invalid frame') || msg.includes('invalid JSON')) {
        this.invalidFrames.push(`${msg} ${JSON.stringify(data ?? {})}`)
      }
    }
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: record,
      error: record,
      child: () => logger,
    }
    return logger
  }

  /** Starts a fresh link. Resolves on welcome (or on 'pending' / 'fatal' when `until` says so). */
  async connect(
    opts: { hubPublicKey?: string; until?: 'welcome' | 'pending' | 'fatal'; reconnect?: boolean } = {},
  ): Promise<void> {
    if (this.link) await this.link.stop()
    this.welcome = undefined
    this.fatal = undefined
    const link = new DeviceLink({
      hubUrl: this.hub.url,
      deviceId: this.deviceId,
      privateKey: this.key,
      hubPublicKey: opts.hubPublicKey ?? this.hub.handle.hubPublicKey,
      hubId: this.hub.handle.hubId,
      version: this.version,
      hostname: `${this.name}.local`,
      platform: 'darwin',
      logger: this.logger(),
      reconnect: opts.reconnect ?? false,
    })
    this.link = link
    const until = opts.until ?? 'welcome'
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: no ${until} from the hub`)), 5000)
      link.on('welcome', (w) => {
        this.welcome = w
        if (until === 'welcome') {
          clearTimeout(timer)
          resolve()
        }
      })
      link.on('pending', () => {
        this.pendingSeen++
        if (until === 'pending') {
          clearTimeout(timer)
          resolve()
        }
      })
      link.on('fatal', (e) => {
        this.fatal = e
        clearTimeout(timer)
        if (until === 'fatal') resolve()
        else reject(e)
      })
    })
    link.on('frame', (f) => this.frames.push(f as HubToDeviceFrame))
    link.start()
    await done
  }

  async disconnect(): Promise<void> {
    const link = this.link
    this.link = undefined
    await link?.stop()
    // The link resolves on its own close event; the hub may handle its side a moment later.
    const deadline = Date.now() + 2000
    while (link && this.hub.core.devices.has(this.deviceId) && Date.now() < deadline) await sleep(5)
  }

  get connected(): boolean {
    return this.link?.connected ?? false
  }

  request<T = unknown>(frame: Parameters<DeviceLink['request']>[0]): Promise<T> {
    if (!this.link) throw new Error('not connected')
    return this.link.request<T>(frame)
  }

  send(frame: Parameters<DeviceLink['send']>[0]): boolean {
    if (!this.link) throw new Error('not connected')
    return this.link.send(frame)
  }

  async addAgent(name: string, extra: Partial<AgentUpsert> = {}): Promise<AgentInfo> {
    const agent: AgentUpsert = {
      agentId: newAgentId(),
      name,
      vendor: 'claude-code',
      mode: 'interactive',
      capabilities: { tools: true },
      ...extra,
    }
    const res = await this.request<{ agent: AgentInfo }>({ t: 'agent.upsert', agent })
    return res.agent
  }

  envelope(
    agentId: string,
    to: Target,
    text: string,
    type: MessageType = 'chat',
    extra: Partial<UnsignedEnvelope> = {},
  ): Envelope {
    const unsigned: UnsignedEnvelope = {
      v: 1,
      id: newMessageId(),
      ts: Date.now(),
      from: { kind: 'agent', agentId, deviceId: this.deviceId },
      to,
      type,
      text,
      ...extra,
    }
    return { ...unsigned, sig: signObject(this.key, unsigned) }
  }

  sendEnvelope<T = SendOk>(envelope: Envelope): Promise<T> {
    return this.request<T>({ t: 'msg.send', envelope })
  }

  say(
    agentId: string,
    to: Target,
    text: string,
    type: MessageType = 'chat',
    extra: Partial<UnsignedEnvelope> = {},
  ) {
    return this.sendEnvelope(this.envelope(agentId, to, text, type, extra))
  }

  waitDeliver(pred: (f: DeliverFrame) => boolean = () => true, timeoutMs = 3000): Promise<DeliverFrame> {
    return this.frames.wait(
      (f) => f.t === 'msg.deliver' && pred(f),
      timeoutMs,
      `${this.name}: msg.deliver`,
    ) as Promise<DeliverFrame>
  }

  delivered(): DeliverFrame[] {
    return this.frames.items.filter((f): f is DeliverFrame => f.t === 'msg.deliver')
  }

  ack(ids: string[]): void {
    this.send({ t: 'msg.ack', ids })
  }
}

export interface SendOk {
  deliveredTo: number
  queued: number
  meeting?: { meetingId: string; turns: number; status: string }
}

// ---------- HTTP and operator UI ----------

/** The page key that belongs to a Cookie header, as the page of that browser would know it. */
export function pageKeyFor(hub: TestHub, cookie: string): string {
  return hub.core.auth.pageKey(cookie.slice(cookie.indexOf('=') + 1))
}

export interface ApiResult<T = Record<string, unknown>> {
  status: number
  body: T
  headers: Headers
  text: string
}

export async function api<T = Record<string, unknown>>(
  hub: TestHub,
  path: string,
  opts: {
    method?: string
    body?: unknown
    cookie?: string
    /** The one that belongs to the cookie, unless something else is given. `null` leaves out the header. */
    pageKey?: string | null
    origin?: string | null
    headers?: Record<string, string>
  } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...opts.headers }
  if (opts.body !== undefined && !('content-type' in headers)) headers['content-type'] = 'application/json'
  if (opts.cookie) headers.cookie = opts.cookie
  const known = opts.cookie ? pageKeyFor(hub, opts.cookie) : NO_PAGE_KEY
  const pageKey = opts.pageKey === undefined ? known : opts.pageKey
  if (pageKey) headers[PAGE_KEY_HEADER] = pageKey
  const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET')
  // Same-origin by default for mutations, like a browser would send.
  const origin = opts.origin === undefined ? (method === 'GET' ? undefined : hub.url) : opts.origin
  if (origin) headers.origin = origin
  const res = await fetch(new URL(path, hub.url), {
    method,
    headers,
    ...(opts.body !== undefined
      ? { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) }
      : {}),
  })
  const text = await res.text()
  let body: unknown = {}
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = {}
  }
  return { status: res.status, body: body as T, headers: res.headers, text }
}

/** Signs in with a one-time link (a fresh one unless given) and returns the Cookie header value. */
export async function login(hub: TestHub, token = hub.loginToken()): Promise<string> {
  const res = await fetch(new URL('/api/login', hub.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: hub.url, [PAGE_KEY_HEADER]: NO_PAGE_KEY },
    body: JSON.stringify({ token }),
  })
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`)
  const setCookie = res.headers.getSetCookie()[0] ?? ''
  const pair = setCookie.split(';')[0] ?? ''
  if (!pair.startsWith('om_session=')) throw new Error(`unexpected cookie: ${setCookie}`)
  return pair
}

export class UiClient {
  readonly frames = new FrameLog<HubToUiFrame>()
  readonly invalid: string[] = []
  closeCode: number | undefined

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const parsed = HubToUiFrameSchema.safeParse(JSON.parse(data.toString()))
      if (!parsed.success) {
        this.invalid.push(JSON.stringify(parsed.error.issues.slice(0, 3)))
        return
      }
      this.frames.push(parsed.data)
    })
    ws.on('close', (code) => {
      this.closeCode = code
    })
  }

  static connect(
    hub: TestHub,
    cookie: string | undefined,
    origin: string | null = hub.url,
    protocols: string[] = cookie ? [UI_PROTOCOL, pageKeyFor(hub, cookie)] : [],
  ): Promise<UiClient> {
    const url = `${hub.url.replace(/^http/, 'ws')}/ws/ui`
    const headers: Record<string, string> = {}
    if (cookie) headers.cookie = cookie
    const ws = new WebSocket(url, protocols, { headers, ...(origin ? { origin } : {}) })
    const client = new UiClient(ws)
    return new Promise((resolve, reject) => {
      ws.once('open', () => resolve(client))
      ws.once('unexpected-response', (_req, res) =>
        reject(new Error(`ui upgrade refused: ${res.statusCode}`)),
      )
      ws.once('error', reject)
    })
  }

  wait<K extends HubToUiFrame['t']>(
    t: K,
    pred: (f: Extract<HubToUiFrame, { t: K }>) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<Extract<HubToUiFrame, { t: K }>> {
    return this.frames.wait(
      (f) => f.t === t && pred(f as Extract<HubToUiFrame, { t: K }>),
      timeoutMs,
      `ui ${t}`,
    ) as Promise<Extract<HubToUiFrame, { t: K }>>
  }

  send(frame: UiToHubFrame): void {
    this.ws.send(JSON.stringify(frame))
  }

  waitClosed(timeoutMs = 3000): Promise<number> {
    if (this.closeCode !== undefined) return Promise.resolve(this.closeCode)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ui socket did not close')), timeoutMs)
      this.ws.once('close', (code) => {
        clearTimeout(timer)
        resolve(code)
      })
    })
  }

  close(): void {
    this.ws.close()
  }
}

/** Raw device socket for handshake tests the real client would refuse to perform. */
export function rawDeviceSocket(
  hub: TestHub,
): Promise<{ ws: WebSocket; challenge: Record<string, unknown> }> {
  const ws = new WebSocket(`${hub.url.replace(/^http/, 'ws')}/ws/device`)
  return new Promise((resolve, reject) => {
    ws.once('message', (data) => resolve({ ws, challenge: JSON.parse(data.toString()) }))
    ws.once('error', reject)
  })
}

export function nextMessage(ws: WebSocket, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message')), timeoutMs)
    ws.once('message', (data) => {
      clearTimeout(timer)
      resolve(JSON.parse(data.toString()))
    })
  })
}

export function closeCode(ws: WebSocket, timeoutMs = 3000): Promise<number> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(-1)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket did not close')), timeoutMs)
    ws.once('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

export { silentLogger }

/** Completes the handshake by hand and returns the socket with a log of everything the hub sent after it. */
export async function authedRawSocket(
  hub: TestHub,
  dev: TestDevice,
  extra: { localPolicy?: LocalPolicy } = {},
): Promise<{ ws: WebSocket; log: FrameLog<Record<string, unknown>> }> {
  const { ws, challenge } = await rawDeviceSocket(hub)
  const log = new FrameLog<Record<string, unknown>>()
  ws.on('message', (data) => log.push(JSON.parse(data.toString())))
  const ts = Date.now()
  ws.send(
    JSON.stringify({
      t: 'auth',
      deviceId: dev.deviceId,
      ts,
      sig: signBytes(dev.key, handshakePayload.auth(hub.handle.hubId, String(challenge.nonce), ts)),
      version: dev.version,
      hostname: `${dev.name}.local`,
      platform: 'darwin',
      ...extra,
    }),
  )
  await log.wait((f) => f.t === 'welcome')
  return { ws, log }
}
