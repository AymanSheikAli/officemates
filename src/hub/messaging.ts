import { verifyObject } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { newMessageId, newRoomId } from '../shared/ids'
import { DEFAULTS, LIMITS } from '../shared/limits'
import type { Envelope, HubToDeviceFrame, Meeting, Principal, Target } from '../shared/protocol'
import type { HubCore } from './core'
import type { AgentRow, RoomRow, RoomStatus, StoredMessage } from './db'
import { SlidingWindowLimiter } from './ratelimit'
import { type HandleLookup, principalLabel, type RoomInfo, roomTopicOf, uiMessage } from './views'

export interface SendResult {
  /** Recipient agents whose machine got the message now. */
  deliveredTo: number
  /** Recipient agents it is stored for (machine offline, or held by a pause). */
  queued: number
  meeting?: Meeting
}

type MemberKey = { kind: 'agent' | 'operator'; id: string }

const dmKey = (a: MemberKey, b: MemberKey): string =>
  [`${a.kind}:${a.id}`, `${b.kind}:${b.id}`].sort().join('|')

const err = (code: ConstructorParameters<typeof OfficematesError>[0], message: string) =>
  new OfficematesError(code, message)

/** Routing, storage and at-least-once delivery of envelopes. */
export class Messaging {
  private readonly rate = new SlidingWindowLimiter([
    { windowMs: 60_000, max: DEFAULTS.RATE_PER_AGENT_PER_MINUTE },
  ])

  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  prune(now: number): void {
    this.rate.prune(now)
  }

  /** Per-agent message budget (policy.rate.perAgentPerMinute). */
  rateCheck(agentId: string, now: number): void {
    const max = this.core.policy.settings.rate.perAgentPerMinute
    const r = this.rate.take(agentId, now, [{ windowMs: 60_000, max }])
    if (!r.ok) {
      throw new OfficematesError('rate_limited', `slow down: at most ${max} messages per minute`, {
        retryAfterMs: r.retryAfterMs,
      })
    }
  }

  /** Agent messages wait while the hub is paused or their room is paused by a brake. */
  isHeld(fromKind: Principal['kind'], roomStatus: RoomStatus | null): boolean {
    return fromKind === 'agent' && (this.core.policy.paused || roomStatus === 'paused')
  }

  // ---------- agent messages ----------

  agentSend(deviceId: string, env: Envelope, now: number): SendResult {
    const db = this.db
    if (env.from.kind !== 'agent') throw err('forbidden', 'machines can only send as their own agents')
    if (env.from.deviceId !== deviceId) throw err('forbidden', 'from.deviceId does not match this machine')
    const sender = this.core.directory.ownAgent(deviceId, env.from.agentId)
    if (env.type === 'system') throw err('forbidden', 'system messages come from the hub only')
    if (Math.abs(now - env.ts) > LIMITS.CLOCK_SKEW_MS) {
      throw err('bad_request', 'message timestamp is outside the allowed window (check the clock)')
    }
    const device = db.getDevice(deviceId)
    if (device?.status !== 'approved') throw err('forbidden', 'machine is not approved')
    if (!verifyObject(device.publicKey, env)) throw err('forbidden', 'invalid envelope signature')
    if (db.messageExists(env.id)) throw err('conflict', 'duplicate message id (replay rejected)')
    this.checkReply(env, sender)
    this.checkArtifactRef(env)
    const target = this.resolveTarget(env, sender)
    this.rateCheck(sender.id, now)
    // The DM room is created only once the message is known to go through.
    const { room, recipients } =
      target.kind === 'dm'
        ? {
            room: this.dmRoom(
              env.from,
              { kind: 'agent', id: sender.id },
              { kind: 'agent', id: target.peer.id },
              now,
            ),
            recipients: [target.peer],
          }
        : target
    const stored = this.store(env, room, recipients, now)
    const result = this.dispatch(stored, room, recipients, now)
    const meeting = this.core.meetings.afterAgentMessage(room.id, now)
    return meeting ? { ...result, meeting } : result
  }

  private checkReply(env: Envelope, sender: AgentRow): void {
    if (env.type === 'answer' && !env.replyTo) throw err('bad_request', 'an answer needs replyTo')
    if (!env.replyTo) return
    const original = this.db.getMessage(env.replyTo)
    if (!original) throw err('not_found', 'replyTo refers to an unknown message')
    if (env.type !== 'answer') return
    const to = original.envelope.to
    const addressedToSender = to.kind === 'agent' && to.agentId === sender.id
    const inSendersRoom = original.roomId !== null && this.db.wasMember(original.roomId, 'agent', sender.id)
    if (!addressedToSender && !inSendersRoom) {
      throw err('forbidden', 'you can only answer messages sent to you or to a meeting you are in')
    }
  }

  private checkArtifactRef(env: Envelope): void {
    if (env.type === 'artifact' && !env.artifact)
      throw err('bad_request', 'an artifact message needs an artifact')
    const ref = env.artifact
    if (!ref) return
    const meta = this.db.getArtifactMeta(ref.name, ref.version)
    if (!meta || meta.sha256 !== ref.sha256 || meta.size !== ref.size || meta.mime !== ref.mime) {
      throw err('bad_request', 'artifact reference does not match a stored artifact (share it first)')
    }
  }

  /** Validates the target without writing anything. */
  private resolveTarget(
    env: Envelope,
    sender: AgentRow,
  ): { kind: 'dm'; peer: AgentRow } | { kind: 'room'; room: RoomRow; recipients: AgentRow[] } {
    const to = env.to
    if (to.kind === 'agent') {
      if (to.agentId === sender.id) throw err('bad_request', 'cannot send a message to yourself')
      return { kind: 'dm', peer: this.core.directory.liveAgent(to.agentId) }
    }
    const room = this.db.getRoom(to.roomId)
    if (!room) throw err('not_found', 'unknown meeting')
    if (room.kind === 'dm') {
      if (!this.db.isActiveMember(room.id, 'agent', sender.id)) throw err('not_found', 'unknown meeting')
    } else {
      if (room.status === 'ended') throw err('conflict', 'this meeting has ended')
      if (!this.db.isActiveMember(room.id, 'agent', sender.id)) {
        throw err('forbidden', 'you are not in this meeting (join it first)')
      }
    }
    const recipients = this.db.activeMemberAgents(room.id).filter((a) => a.id !== sender.id)
    return { kind: 'room', room, recipients }
  }

  /** The DM room for a pair, created on first use. */
  dmRoom(createdBy: Principal, a: MemberKey, b: MemberKey, now: number): RoomRow {
    const key = dmKey(a, b)
    const existing = this.db.getDmRoom(key)
    if (existing) return existing
    const room: RoomRow = {
      id: newRoomId(now),
      kind: 'dm',
      dmKey: key,
      topic: null,
      agenda: null,
      createdBy,
      createdAt: now,
      status: 'active',
      turns: 0,
      maxTurns: 0,
      deadline: 0,
      lastMessageAt: now,
      summary: null,
      endedAt: null,
      endReason: null,
      warned: false,
      pausedAt: null,
      loopFloor: 0,
    }
    this.db.tx(() => {
      this.db.insertRoom(room)
      this.db.joinRoom(room.id, a.kind, a.id, now)
      this.db.joinRoom(room.id, b.kind, b.id, now)
    })
    return room
  }

  // ---------- hub-originated messages ----------

  operatorSay(to: Target, text: string, now: number): StoredMessage {
    const operatorId = this.core.identity.operatorId
    let room: RoomRow
    let recipients: AgentRow[]
    if (to.kind === 'agent') {
      const target = this.core.directory.liveAgent(to.agentId)
      room = this.dmRoom(
        { kind: 'operator', operatorId },
        { kind: 'operator', id: operatorId },
        { kind: 'agent', id: target.id },
        now,
      )
      recipients = [target]
    } else {
      const found = this.db.getRoom(to.roomId)
      if (found?.kind !== 'meeting') throw err('not_found', 'unknown meeting')
      if (found.status === 'ended') throw err('conflict', 'this meeting has ended')
      // Operators join a meeting by speaking in it.
      this.db.joinRoom(found.id, 'operator', operatorId, now)
      room = found
      recipients = this.db.activeMemberAgents(found.id)
    }
    const env = this.core.signEnvelope({
      v: 1,
      id: newMessageId(now),
      ts: now,
      from: { kind: 'operator', operatorId },
      to,
      type: 'chat',
      text,
    })
    const stored = this.store(env, room, recipients, now)
    this.dispatch(stored, room, recipients, now)
    if (room.kind === 'meeting') {
      const updated = this.db.getRoom(room.id)
      if (updated) this.core.broadcastMeeting(updated)
    }
    return stored
  }

  system(room: RoomRow, to: Target, text: string, recipients: AgentRow[], now: number): StoredMessage {
    const env = this.core.signEnvelope({
      v: 1,
      id: newMessageId(now),
      ts: now,
      from: { kind: 'system' },
      to,
      type: 'system',
      text: text.slice(0, LIMITS.TEXT_MAX),
    })
    const stored = this.store(env, room, recipients, now)
    this.dispatch(stored, room, recipients, now)
    return stored
  }

  // ---------- storage and delivery ----------

  private store(env: Envelope, room: RoomRow, recipients: AgentRow[], now: number): StoredMessage {
    const countsAsTurn = env.from.kind === 'agent' && room.kind === 'meeting'
    this.db.tx(() => {
      this.db.insertMessage(env, room.id, now)
      for (const r of recipients) this.db.insertDelivery(env.id, r.deviceId, r.id, now)
      this.db.recordRoomMessage(room.id, now, countsAsTurn)
    })
    return { envelope: env, roomId: room.id, receivedAt: now }
  }

  private dispatch(
    m: StoredMessage,
    room: RoomRow,
    recipients: AgentRow[],
    now: number,
  ): { deliveredTo: number; queued: number } {
    const handles = this.core.handleLookup()
    const info: RoomInfo = { kind: room.kind, topic: room.topic }
    const held = this.isHeld(m.envelope.from.kind, room.status)
    const perDevice = new Map<string, number>()
    for (const r of recipients) perDevice.set(r.deviceId, (perDevice.get(r.deviceId) ?? 0) + 1)
    let deliveredTo = 0
    let queued = 0
    for (const [deviceId, count] of perDevice) {
      if (!held && this.core.devices.has(deviceId)) {
        // One frame per machine: the daemon fans out to its local recipients.
        this.core.toDevice(deviceId, this.deliverFrame(m, info, handles))
        this.db.markSent(m.envelope.id, deviceId, now)
        deliveredTo += count
      } else {
        queued += count
      }
    }
    this.core.toUis({ t: 'message', message: uiMessage(m, info, handles) })
    return { deliveredTo, queued }
  }

  private deliverFrame(m: StoredMessage, room: RoomInfo, handles: HandleLookup): HubToDeviceFrame {
    const ui: { fromLabel: string; roomTopic?: string } = {
      fromLabel: principalLabel(m.envelope.from, handles).slice(0, 120),
    }
    const topic = roomTopicOf(room)
    if (topic !== undefined) ui.roomTopic = topic
    const frame: Extract<HubToDeviceFrame, { t: 'msg.deliver' }> = {
      t: 'msg.deliver',
      envelope: m.envelope,
      ui,
    }
    if (m.envelope.from.kind === 'agent') {
      // Lets receivers pin (TOFU) and verify the sender's device key.
      const key = this.db.getDevice(m.envelope.from.deviceId)?.publicKey
      if (key) frame.senderPublicKey = key
    }
    return frame
  }

  ack(deviceId: string, ids: readonly string[], now: number): void {
    if (ids.length === 0) return
    this.db.tx(() => {
      for (const id of ids) this.db.ackDelivery(id, deviceId, now)
    })
  }

  /** On (re)connect: everything still unacknowledged for the device, except what a pause holds. */
  redeliver(deviceId: string, now: number): number {
    return this.flushDevice(deviceId, { onlyUnsent: false }, now)
  }

  /** After a pause lifts: push what was held, to every connected machine. */
  flushHeld(now: number, roomId?: string): void {
    for (const deviceId of this.db.devicesWithUnsent(roomId)) {
      this.flushDevice(
        deviceId,
        roomId === undefined ? { onlyUnsent: true } : { onlyUnsent: true, roomId },
        now,
      )
    }
  }

  private flushDevice(deviceId: string, opts: { onlyUnsent: boolean; roomId?: string }, now: number): number {
    if (!this.core.devices.has(deviceId)) return 0
    const handles = this.core.handleLookup()
    let sent = 0
    for (const m of this.db.listUndelivered(deviceId, opts)) {
      if (this.isHeld(m.envelope.from.kind, m.roomStatus)) continue
      this.core.toDevice(deviceId, this.deliverFrame(m, { kind: m.roomKind, topic: m.roomTopic }, handles))
      this.db.markSent(m.envelope.id, deviceId, now)
      sent++
    }
    return sent
  }
}
