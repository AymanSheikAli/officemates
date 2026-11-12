import type { KeyObject } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { canonicalJson } from '../shared/canonical'
import {
  deviceIdFor,
  generateKeyPair,
  loadPrivateKey,
  sha256Hex,
  signBytes,
  signObject,
} from '../shared/crypto'
import { DeviceLink } from '../shared/device-link'
import { OfficematesError } from '../shared/errors'
import { newAgentId, newMessageId } from '../shared/ids'
import type { Logger } from '../shared/log'
import { pairDevice } from '../shared/pair-client'
import {
  type Activity,
  type AgentInfo,
  type AgentStatus,
  type Approval,
  type ApprovalRequest,
  type ArtifactMeta,
  type ArtifactRef,
  artifactSigningPayload,
  type Envelope,
  type HubToDeviceFrame,
  type Meeting,
  type MessageType,
  type Target,
  type UnsignedEnvelope,
  type UsageDelta,
} from '../shared/protocol'
import { VERSION } from '../shared/version'
import type { AgentSpec, MachineSpec } from './cast'

/**
 * Simulated machines: real ed25519 keys, real pairing over HTTP, real signed device protocol over
 * WebSocket. Only the agents' minds are scripted.
 */

export type DeliverFrame = Extract<HubToDeviceFrame, { t: 'msg.deliver' }>
export type DecisionFrame = Extract<HubToDeviceFrame, { t: 'approval.decision' }>

export interface HubAccess {
  url: string
  hubId: string
  hubPublicKey: string
  /** A fresh single-use, auto-approved invite code. */
  invite(): string
}

export interface SendResult {
  deliveredTo: number
  queued: number
  meeting?: Meeting
}

interface MachineEvents {
  deliver: [DeliverFrame]
  decision: [DecisionFrame]
  meeting: [Meeting]
}

export class SimMachine extends EventEmitter<MachineEvents> {
  readonly deviceId: string
  readonly publicKey: string
  readonly agents: SimAgent[] = []
  paused = false
  private readonly key: KeyObject
  private link: DeviceLink | undefined
  private readonly seen = new Set<string>()
  private welcomed = 0

  constructor(
    readonly spec: MachineSpec,
    private readonly hub: HubAccess,
    private readonly log: Logger,
  ) {
    super()
    const pair = generateKeyPair()
    this.key = loadPrivateKey(pair.privateKeyPem)
    this.publicKey = pair.publicKey
    this.deviceId = deviceIdFor(pair.publicKey)
  }

  get connected(): boolean {
    return this.link?.connected ?? false
  }

  /** Pairs with an invite code, then opens the device link. Resolves on the first `welcome`. */
  async join(timeoutMs = 10_000): Promise<void> {
    const paired = await pairDevice({
      hubUrl: this.hub.url,
      code: this.hub.invite(),
      publicKey: this.publicKey,
      name: this.spec.name,
      hostname: this.spec.hostname,
      platform: this.spec.platform,
      version: VERSION,
    })
    if (paired.hub.publicKey !== this.hub.hubPublicKey || paired.hub.id !== this.hub.hubId) {
      throw new OfficematesError('forbidden', 'demo hub answered with a different identity')
    }
    if (paired.status !== 'approved') throw new OfficematesError('pending', 'demo machine was not approved')
    const link = new DeviceLink({
      hubUrl: this.hub.url,
      deviceId: this.deviceId,
      privateKey: this.key,
      hubPublicKey: paired.hub.publicKey,
      hubId: paired.hub.id,
      version: VERSION,
      hostname: this.spec.hostname,
      platform: this.spec.platform,
      logger: this.log,
      reconnect: true,
    })
    this.link = link
    link.on('frame', (f) => this.onFrame(f))
    link.on('fatal', (e) => {
      this.log.warn('demo machine was refused by the hub', { machine: this.spec.name, code: e.code })
    })
    const first = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new OfficematesError('timeout', `${this.spec.name} got no welcome`)),
        timeoutMs,
      )
      link.on('welcome', (w) => {
        this.paused = w.policy.paused
        this.welcomed++
        if (this.welcomed === 1) {
          clearTimeout(timer)
          resolve()
        } else {
          void this.restore()
        }
      })
      link.once('fatal', (e) => {
        clearTimeout(timer)
        reject(e)
      })
    })
    link.start()
    await first
  }

  /** After a reconnect the hub has the agents offline: register them again and repeat their status. */
  private async restore(): Promise<void> {
    for (const agent of this.agents) {
      try {
        await agent.register()
        agent.resendStatus()
      } catch (e) {
        this.log.debug('re-register failed', { agent: agent.spec.name, error: String(e) })
      }
    }
  }

  async addAgent(spec: AgentSpec): Promise<SimAgent> {
    const agent = new SimAgent(this, spec)
    await agent.register()
    this.agents.push(agent)
    return agent
  }

  private onFrame(frame: HubToDeviceFrame): void {
    switch (frame.t) {
      case 'msg.deliver': {
        // At-least-once delivery: acknowledge every copy, act on the first.
        this.link?.send({ t: 'msg.ack', ids: [frame.envelope.id] })
        if (this.seen.has(frame.envelope.id)) return
        this.seen.add(frame.envelope.id)
        if (this.seen.size > 5000) this.seen.clear()
        this.emit('deliver', frame)
        return
      }
      case 'approval.decision':
        this.emit('decision', frame)
        return
      case 'meeting.update':
        this.emit('meeting', frame.meeting)
        return
      case 'control':
        this.paused = frame.action === 'pause'
        return
      case 'policy':
        this.paused = frame.policy.paused
        return
      default:
        return
    }
  }

  request<T>(frame: Parameters<DeviceLink['request']>[0], timeoutMs?: number): Promise<T> {
    if (!this.link) return Promise.reject(new OfficematesError('unavailable', 'not joined'))
    return this.link.request<T>(frame, timeoutMs)
  }

  send(frame: Parameters<DeviceLink['send']>[0]): boolean {
    return this.link?.send(frame) ?? false
  }

  sign(payload: object): string {
    return signObject(this.key, payload)
  }

  signRaw(data: string): string {
    return signBytes(this.key, data)
  }

  async stop(): Promise<void> {
    const link = this.link
    this.link = undefined
    this.removeAllListeners()
    await link?.stop()
  }
}

export class SimAgent {
  readonly agentId = newAgentId()
  info: AgentInfo | undefined
  private status: AgentStatus = { state: 'idle', since: Date.now() }

  constructor(
    readonly machine: SimMachine,
    readonly spec: AgentSpec,
  ) {}

  get handle(): string {
    return this.info?.handle ?? `${this.spec.name}@${this.machine.spec.name}`
  }

  get currentStatus(): AgentStatus {
    return this.status
  }

  async register(): Promise<AgentInfo> {
    const res = await this.machine.request<{ agent: AgentInfo }>({
      t: 'agent.upsert',
      agent: {
        agentId: this.agentId,
        name: this.spec.name,
        role: this.spec.role,
        vendor: this.spec.vendor,
        mode: this.spec.mode,
        cwd: this.spec.cwd,
        project: this.spec.project,
        model: this.spec.model,
        capabilities: { tools: true },
      },
    })
    this.info = res.agent
    return res.agent
  }

  /** `since` only moves when the state changes, like a real session. */
  setStatus(state: AgentStatus['state'], activity?: Activity, note?: string): void {
    const now = Date.now()
    const next: AgentStatus = { state, since: state === this.status.state ? this.status.since : now }
    if (activity) next.activity = activity
    if (note) next.note = note.slice(0, 80)
    this.status = next
    this.machine.send({ t: 'agent.status', agentId: this.agentId, status: next })
  }

  resendStatus(): void {
    this.machine.send({ t: 'agent.status', agentId: this.agentId, status: this.status })
  }

  usage(delta: UsageDelta): void {
    this.machine.send({ t: 'usage', agentId: this.agentId, delta })
  }

  envelope(
    to: Target,
    type: MessageType,
    text: string,
    extra: { replyTo?: string; artifact?: ArtifactRef } = {},
  ): Envelope {
    const unsigned: UnsignedEnvelope = {
      v: 1,
      id: newMessageId(),
      ts: Date.now(),
      from: { kind: 'agent', agentId: this.agentId, deviceId: this.machine.deviceId },
      to,
      type,
      text,
      ...extra,
    }
    return { ...unsigned, sig: this.machine.sign(unsigned) }
  }

  send(envelope: Envelope): Promise<SendResult> {
    return this.machine.request<SendResult>({ t: 'msg.send', envelope })
  }

  async startMeeting(topic: string, agenda: string | undefined, invite: string[]): Promise<Meeting> {
    const res = await this.machine.request<{ meeting: Meeting }>({
      t: 'meeting.start',
      by: this.agentId,
      topic,
      ...(agenda ? { agenda } : {}),
      invite,
    })
    return res.meeting
  }

  async endMeeting(meetingId: string, summary: string): Promise<Meeting> {
    const res = await this.machine.request<{ meeting: Meeting }>({
      t: 'meeting.end',
      meetingId,
      by: this.agentId,
      summary,
    })
    return res.meeting
  }

  async putArtifact(draft: {
    name: string
    mime: string
    content: string
    roomId?: string
    note?: string
  }): Promise<ArtifactMeta> {
    const sha256 = sha256Hex(draft.content)
    const payload = artifactSigningPayload({
      by: { kind: 'agent', agentId: this.agentId, deviceId: this.machine.deviceId },
      name: draft.name,
      mime: draft.mime,
      sha256,
      ...(draft.roomId ? { roomId: draft.roomId } : {}),
      ...(draft.note ? { note: draft.note } : {}),
    })
    const res = await this.machine.request<{ artifact: ArtifactMeta }>({
      t: 'artifact.put',
      by: this.agentId,
      name: draft.name,
      mime: draft.mime,
      content: draft.content,
      ...(draft.roomId ? { roomId: draft.roomId } : {}),
      ...(draft.note ? { note: draft.note } : {}),
      sig: this.machine.signRaw(canonicalJson(payload)),
    })
    return res.artifact
  }

  /** The caller picks the id so it can listen for the decision before the request goes out. */
  async requestApproval(
    draft: Omit<ApprovalRequest, 'agentId' | 'kind' | 'expiresAt'>,
    ttlMs: number,
  ): Promise<Approval> {
    const res = await this.machine.request<{ approval: Approval }>({
      t: 'approval.request',
      approval: { ...draft, agentId: this.agentId, kind: 'blocking', expiresAt: Date.now() + ttlMs },
    })
    return res.approval
  }
}
