import type { KeyObject } from 'node:crypto'
import { deviceIdFor, generateKeyPair, loadPrivateKey, signObject } from '../src/shared/crypto'
import { DeviceLink } from '../src/shared/device-link'
import { newAgentId, newMessageId } from '../src/shared/ids'
import { pairDevice } from '../src/shared/pair-client'
import {
  type AgentInfo,
  type AgentStatus,
  type AgentUpsert,
  type HubToDeviceFrame,
  type MessageType,
  type Target,
  TEAM_ROOM_ID,
  type UnsignedEnvelope,
} from '../src/shared/protocol'
import type { UiHub } from './hub'

export interface DeviceOptions {
  platform?: string
  /** What the machine says it runs. */
  version?: string
}

/** A simulated machine: real keys, real pairing, the real device protocol. */
export class Device {
  readonly key: KeyObject
  readonly publicKey: string
  readonly deviceId: string
  link: DeviceLink | undefined
  readonly frames: HubToDeviceFrame[] = []

  private readonly platform: string
  private readonly version: string

  constructor(
    private readonly hub: UiHub,
    readonly name: string,
    opts: DeviceOptions = {},
  ) {
    this.platform = opts.platform ?? 'darwin'
    this.version = opts.version ?? '0.2.0'
    const kp = generateKeyPair()
    this.key = loadPrivateKey(kp.privateKeyPem)
    this.publicKey = kp.publicKey
    this.deviceId = deviceIdFor(kp.publicKey)
  }

  /** A machine that is let in and connected. */
  static async online(hub: UiHub, name: string, opts: DeviceOptions = {}): Promise<Device> {
    const d = new Device(hub, name, opts)
    await d.pair(hub.handle.createInvite({ autoApprove: true }).display)
    await d.connect()
    return d
  }

  /** What `officemates join <url> <code>` does first. */
  async pair(code: string): Promise<void> {
    await pairDevice({
      hubUrl: this.hub.url,
      code,
      publicKey: this.publicKey,
      name: this.name,
      hostname: `${this.name}.local`,
      platform: this.platform,
      version: this.version,
    })
  }

  connect(): Promise<void> {
    const link = new DeviceLink({
      hubUrl: this.hub.url,
      deviceId: this.deviceId,
      privateKey: this.key,
      hubPublicKey: this.hub.handle.hubPublicKey,
      hubId: this.hub.handle.hubId,
      version: this.version,
      hostname: `${this.name}.local`,
      platform: this.platform,
      reconnect: false,
    })
    this.link = link
    link.on('frame', (f) => this.frames.push(f as HubToDeviceFrame))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: no welcome`)), 5000)
      link.on('welcome', () => {
        clearTimeout(timer)
        resolve()
      })
      link.on('fatal', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      link.start()
    })
  }

  private get l(): DeviceLink {
    if (!this.link) throw new Error('not connected')
    return this.link
  }

  async agent(name: string, extra: Partial<AgentUpsert> = {}): Promise<AgentInfo> {
    const agent: AgentUpsert = {
      agentId: newAgentId(),
      name,
      vendor: 'claude-code',
      mode: 'interactive',
      capabilities: { tools: true },
      ...extra,
    }
    const res = await this.l.request<{ agent: AgentInfo }>({ t: 'agent.upsert', agent })
    return res.agent
  }

  status(agentId: string, status: Omit<AgentStatus, 'since'>): void {
    this.l.send({ t: 'agent.status', agentId, status: { ...status, since: Date.now() } })
  }

  request<T>(frame: Parameters<DeviceLink['request']>[0]): Promise<T> {
    return this.l.request<T>(frame)
  }

  say(
    agentId: string,
    to: Target,
    text: string,
    type: MessageType = 'chat',
    replyTo?: string,
  ): Promise<unknown> {
    const unsigned: UnsignedEnvelope = {
      v: 1,
      id: newMessageId(),
      ts: Date.now(),
      from: { kind: 'agent', agentId, deviceId: this.deviceId },
      to,
      type,
      ...(replyTo ? { replyTo } : {}),
      text,
    }
    return this.l.request({ t: 'msg.send', envelope: { ...unsigned, sig: signObject(this.key, unsigned) } })
  }

  /** Answers in the team chat. */
  answer(agentId: string, text: string, replyTo: string): Promise<unknown> {
    return this.say(agentId, { kind: 'room', roomId: TEAM_ROOM_ID }, text, 'answer', replyTo)
  }

  /** Tells the hub that an agent took these messages into its context. */
  ack(...ids: string[]): void {
    this.l.send({ t: 'msg.ack', ids })
  }

  /** The next message with this text, as the machine gets it. */
  delivered(text: string): Promise<Extract<HubToDeviceFrame, { t: 'msg.deliver' }>> {
    return this.waitFrame('msg.deliver', (f) => f.envelope.text === text)
  }

  waitFrame<T extends HubToDeviceFrame['t']>(
    t: T,
    pred: (f: Extract<HubToDeviceFrame, { t: T }>) => boolean = () => true,
    timeoutMs = 8000,
  ): Promise<Extract<HubToDeviceFrame, { t: T }>> {
    const match = (f: HubToDeviceFrame): f is Extract<HubToDeviceFrame, { t: T }> =>
      f.t === t && pred(f as Extract<HubToDeviceFrame, { t: T }>)
    const found = this.frames.find(match)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: no ${t}`)), timeoutMs)
      this.l.on('frame', (f) => {
        if (match(f as HubToDeviceFrame)) {
          clearTimeout(timer)
          resolve(f as Extract<HubToDeviceFrame, { t: T }>)
        }
      })
    })
  }

  async stop(): Promise<void> {
    await this.link?.stop()
    this.link = undefined
  }
}
