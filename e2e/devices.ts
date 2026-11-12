import type { KeyObject } from 'node:crypto'
import { deviceIdFor, generateKeyPair, loadPrivateKey, signObject } from '../src/shared/crypto'
import { DeviceLink } from '../src/shared/device-link'
import { newAgentId, newMessageId } from '../src/shared/ids'
import { pairDevice } from '../src/shared/pair-client'
import type {
  AgentInfo,
  AgentStatus,
  AgentUpsert,
  HubToDeviceFrame,
  MessageType,
  Target,
  UnsignedEnvelope,
} from '../src/shared/protocol'
import type { UiHub } from './hub'

/** A simulated machine: real keys, real pairing, the real device protocol. */
export class Device {
  readonly key: KeyObject
  readonly publicKey: string
  readonly deviceId: string
  link: DeviceLink | undefined
  readonly frames: HubToDeviceFrame[] = []

  constructor(
    private readonly hub: UiHub,
    readonly name: string,
  ) {
    const kp = generateKeyPair()
    this.key = loadPrivateKey(kp.privateKeyPem)
    this.publicKey = kp.publicKey
    this.deviceId = deviceIdFor(kp.publicKey)
  }

  static async online(hub: UiHub, name: string, platform = 'darwin'): Promise<Device> {
    const d = new Device(hub, name)
    const invite = hub.handle.createInvite({ autoApprove: true }).display
    await pairDevice({
      hubUrl: hub.url,
      code: invite,
      publicKey: d.publicKey,
      name,
      hostname: `${name}.local`,
      platform,
      version: '0.1.0',
    })
    await d.connect(platform)
    return d
  }

  connect(platform: string): Promise<void> {
    const link = new DeviceLink({
      hubUrl: this.hub.url,
      deviceId: this.deviceId,
      privateKey: this.key,
      hubPublicKey: this.hub.handle.hubPublicKey,
      hubId: this.hub.handle.hubId,
      version: '0.1.0',
      hostname: `${this.name}.local`,
      platform,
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

  say(agentId: string, to: Target, text: string, type: MessageType = 'chat'): Promise<unknown> {
    const unsigned: UnsignedEnvelope = {
      v: 1,
      id: newMessageId(),
      ts: Date.now(),
      from: { kind: 'agent', agentId, deviceId: this.deviceId },
      to,
      type,
      text,
    }
    return this.l.request({ t: 'msg.send', envelope: { ...unsigned, sig: signObject(this.key, unsigned) } })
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
