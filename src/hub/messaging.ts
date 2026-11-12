import { verifyObject } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { newMessageId, newRoomId } from '../shared/ids'
import { DEFAULTS, LIMITS } from '../shared/limits'
import type { Envelope, HubToDeviceFrame, Meeting, Principal, Target } from '../shared/protocol'
import { cleanMultiline } from '../shared/text'
import type { DeviceConn, HubCore } from './core'
import type { AgentRow, DeliveryCursor, RoomRow, RoomStatus, StalledDelivery, StoredMessage } from './db'
import { AmountWindow, SlidingWindowLimiter } from './ratelimit'
import {
  deliveryStatus,
  type HandleLookup,
  principalLabel,
  type RoomInfo,
  roomTopicOf,
  uiMessage,
} from './views'

/** A message unacknowledged this long (since it last reached the machine, or was stored) has stalled. */
export const STALL_MS = 5 * 60_000

/** A backlog flush pauses while this much is still buffered for the machine. */
const FLUSH_LOW_WATER = 1024 * 1024
/** Messages read from the database per backlog page. */
const FLUSH_PAGE = 100
const FLUSH_WAIT_MS = 20
/** One "queue full" toast per agent per this long. */
const QUEUE_NOTICE_MS = 10 * 60_000
/** Old messages deleted per batch (a few batches per housekeeping run). */
const PRUNE_BATCH = 5000

interface FlushOpts {
  onlyUnsent: boolean
  roomId?: string
}

/** A backlog being sent to one connection, page by page, as fast as the machine reads it. */
interface Flush {
  conn: DeviceConn
  opts: FlushOpts
  cursor: DeliveryCursor | undefined
  /** Asked for again while running: one more pass when this one ends. */
  again: FlushOpts | undefined
  timer: NodeJS.Timeout | undefined
}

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
  private readonly deviceRate = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }])
  private readonly bytesPerMinute = new AmountWindow(60_000)
  private readonly bytesPerDay = new AmountWindow(24 * 60 * 60_000)
  private readonly flushes = new Map<string, Flush>()
  private readonly queueNotices = new Map<string, number>()

  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  prune(now: number): void {
    this.rate.prune(now)
    this.deviceRate.prune(now)
    this.bytesPerMinute.prune(now)
    this.bytesPerDay.prune(now)
    for (const [k, t] of this.queueNotices) if (now - t > QUEUE_NOTICE_MS) this.queueNotices.delete(k)
    const cutoff = now - this.core.limits.messageRetentionMs
    for (let i = 0; i < 4; i++) if (this.db.pruneMessages(cutoff, PRUNE_BATCH) < PRUNE_BATCH) break
    this.db.pruneApprovals(cutoff)
    this.db.pruneRooms(cutoff, PRUNE_BATCH)
  }

  /** Text a machine's agents may store on the hub, per minute and per day. */
  private bytesCheck(deviceId: string, bytes: number, now: number): void {
    const { deviceMessageBytesPerMinute: perMinute, deviceMessageBytesPerDay: perDay } = this.core.limits
    const wait = Math.max(
      this.bytesPerMinute.retryAfter(deviceId, bytes, perMinute, now),
      this.bytesPerDay.retryAfter(deviceId, bytes, perDay, now),
    )
    if (wait !== 0) {
      throw new OfficematesError(
        'rate_limited',
        'slow down: the agents on this machine sent too much text recently; share long content as an artifact',
        wait > 0 ? { retryAfterMs: wait } : {},
      )
    }
    this.bytesPerMinute.add(deviceId, bytes, now)
    this.bytesPerDay.add(deviceId, bytes, now)
  }

  /**
   * Message budget of the agent (policy.rate.perAgentPerMinute) and of its whole machine (limits): a
   * machine registers as many agents as it likes.
   */
  rateCheck(agent: AgentRow, now: number): void {
    const max = this.core.policy.settings.rate.perAgentPerMinute
    const deviceMax = this.core.limits.deviceMessagesPerMinute
    const mine = [{ windowMs: 60_000, max }]
    const machine = [{ windowMs: 60_000, max: deviceMax }]
    const waitAgent = this.rate.retryAfter(agent.id, now, mine)
    const waitDevice = this.deviceRate.retryAfter(agent.deviceId, now, machine)
    if (waitAgent > 0 || waitDevice > 0) {
      const message =
        waitAgent > 0
          ? `slow down: at most ${max} messages per minute`
          : `slow down: the agents on this machine may send at most ${deviceMax} messages per minute together`
      throw new OfficematesError('rate_limited', message, { retryAfterMs: Math.max(waitAgent, waitDevice) })
    }
    this.rate.hit(agent.id, now, mine)
    this.deviceRate.hit(agent.deviceId, now, machine)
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
    this.rateCheck(sender, now)
    this.bytesCheck(deviceId, Buffer.byteLength(env.text), now)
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

  operatorSay(to: Target, rawText: string, now: number): StoredMessage {
    const operatorId = this.core.identity.operatorId
    // Pasted text may carry terminal escapes or CRLF; the hub signs this one itself, so it cleans it.
    const text = cleanMultiline(rawText, LIMITS.TEXT_MAX)
    if (!text.trim()) throw err('bad_request', 'the message is empty')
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
    const cap = this.core.limits.queuedPerAgent
    const dropped = new Map<string, string[]>()
    this.db.tx(() => {
      this.db.insertMessage(env, room.id, now)
      for (const r of recipients) this.db.insertDelivery(env.id, r.deviceId, r.id, now)
      this.db.recordRoomMessage(room.id, now, countsAsTurn)
      // A queue that only grows (a machine away for long, a flood) is cut from its oldest end.
      for (const r of recipients) {
        const over = this.db.countOpenDeliveries(r.id) - cap
        if (over > 0) dropped.set(r.id, this.db.dropOldestDeliveries(r.id, over, now))
      }
    })
    for (const [agentId, ids] of dropped) this.queueFull(agentId, ids, now)
    return { envelope: env, roomId: room.id, receivedAt: now }
  }

  private queueFull(agentId: string, ids: readonly string[], now: number): void {
    this.core.pushDelivery(ids)
    this.core.log.warn('message queue full; gave up the oldest messages', { agentId, dropped: ids.length })
    const last = this.queueNotices.get(agentId) ?? 0
    if (now - last < QUEUE_NOTICE_MS) return
    this.queueNotices.set(agentId, now)
    const cap = this.core.limits.queuedPerAgent
    this.core.toast(
      'warn',
      `The message queue for ${this.core.handleOf(agentId)} is full (${cap} waiting): the oldest were given up.`,
    )
    // The agent learns it too, once it reads its messages again.
    const agent = this.db.getAgent(agentId)
    if (!agent) return
    const operatorId = this.core.identity.operatorId
    const room = this.dmRoom(
      { kind: 'operator', operatorId },
      { kind: 'operator', id: operatorId },
      { kind: 'agent', id: agentId },
      now,
    )
    this.system(
      room,
      { kind: 'agent', agentId },
      `Older messages to you were given up unread: more than ${cap} were waiting for you. Ask colleagues to send again what still matters.`,
      [agent],
      now,
    )
  }

  /** Operator action: give up everything still queued for a machine. Returns the number of messages. */
  clearQueue(deviceId: string, actor: string): number {
    const now = this.core.now()
    this.cancelFlush(deviceId)
    const ids = this.db.clearDeviceQueue(deviceId, now)
    this.core.audit(actor, 'device.clear_queue', deviceId, { messages: ids.length })
    this.core.pushDelivery(ids.slice(0, 500))
    return ids.length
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
      if (!held && this.flushCovers(deviceId, room.id, m.receivedAt)) {
        // The machine is catching up on a backlog: the flush sends this one in order after it.
        deliveredTo += count
      } else if (!held && this.core.devices.has(deviceId)) {
        // One frame per machine: the daemon fans out to its local recipients.
        const local = recipients.filter((r) => r.deviceId === deviceId).map((r) => r.id)
        this.core.toDevice(deviceId, this.deliverFrame(m, info, handles, local))
        this.db.markSent(m.envelope.id, deviceId, now)
        deliveredTo += count
      } else {
        queued += count
      }
    }
    const delivery = deliveryStatus({
      recipients: recipients.length,
      delivered: deliveredTo,
      acked: 0,
      stalled: 0,
    })
    this.core.toUis({ t: 'message', message: uiMessage(m, info, handles, delivery) })
    return { deliveredTo, queued }
  }

  private deliverFrame(
    m: StoredMessage,
    room: RoomInfo,
    handles: HandleLookup,
    recipients: readonly string[],
  ): HubToDeviceFrame {
    const ui: { fromLabel: string; roomTopic?: string } = {
      fromLabel: principalLabel(m.envelope.from, handles).slice(0, 120),
    }
    const topic = roomTopicOf(room)
    if (topic !== undefined) ui.roomTopic = topic
    // Recipients come from the delivery records: the machine needs no copy of the meeting to fan out (a
    // meeting may have started and ended while it was away).
    const frame: Extract<HubToDeviceFrame, { t: 'msg.deliver' }> = {
      t: 'msg.deliver',
      envelope: m.envelope,
      ui,
      recipients: [...new Set(recipients)].slice(0, 1000),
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
    this.core.pushDelivery(ids)
  }

  /** 5 s ticker: deliveries that just passed STALL_MS are flagged once and the operator gets one toast. */
  checkStalled(now: number): void {
    const stalled = this.db.markStalledDeliveries(now - STALL_MS, now, this.core.policy.paused)
    if (stalled.length === 0) return
    this.core.pushDelivery(stalled.map((d) => d.messageId))
    this.core.toast('warn', this.stallText(stalled))
  }

  private stallText(stalled: readonly StalledDelivery[]): string {
    const byAgent = new Map<string, { count: number; deviceId: string }>()
    for (const d of stalled) {
      const entry = byAgent.get(d.agentId) ?? { count: 0, deviceId: d.deviceId }
      entry.count++
      byAgent.set(d.agentId, entry)
    }
    const parts: string[] = []
    for (const [agentId, { count, deviceId }] of byAgent) {
      const what = `${count} message${count === 1 ? '' : 's'} to ${this.core.handleOf(agentId)}`
      let why = 'not picked up yet'
      if (!this.core.devices.has(deviceId))
        why = `${this.db.getDevice(deviceId)?.name ?? 'its machine'} is offline`
      else if (this.db.getAgent(agentId)?.online === false) why = 'the agent is not running'
      parts.push(`${what} (${why})`)
    }
    const shown = parts.slice(0, 3).join('; ')
    const more = parts.length > 3 ? `; and ${parts.length - 3} more` : ''
    return `Undelivered for more than ${STALL_MS / 60_000} minutes: ${shown}${more}.`
  }

  /** On (re)connect: everything still unacknowledged for the device, except what a pause holds. */
  redeliver(deviceId: string, _now: number): void {
    this.cancelFlush(deviceId)
    this.startFlush(deviceId, { onlyUnsent: false })
  }

  /** After a pause lifts: push what was held, to every connected machine. */
  flushHeld(_now: number, roomId?: string): void {
    for (const deviceId of this.db.devicesWithUnsent(roomId)) {
      this.startFlush(deviceId, roomId === undefined ? { onlyUnsent: true } : { onlyUnsent: true, roomId })
    }
  }

  /** A running flush will reach this new message (same room filter, not behind its cursor). */
  private flushCovers(deviceId: string, roomId: string, receivedAt: number): boolean {
    const f = this.flushes.get(deviceId)
    if (!f || this.core.devices.get(deviceId) !== f.conn) return false
    if (f.opts.roomId !== undefined && f.opts.roomId !== roomId) return false
    return f.cursor === undefined || receivedAt >= f.cursor.receivedAt
  }

  private startFlush(deviceId: string, opts: FlushOpts): void {
    const conn = this.core.devices.get(deviceId)
    if (!conn) return
    const running = this.flushes.get(deviceId)
    if (running && running.conn === conn) {
      running.again = running.again ? mergeFlushOpts(running.again, opts) : opts
      return
    }
    if (running) this.cancelFlush(deviceId)
    const flush: Flush = { conn, opts, cursor: undefined, again: undefined, timer: undefined }
    this.flushes.set(deviceId, flush)
    this.continueFlush(deviceId, flush)
  }

  private cancelFlush(deviceId: string): void {
    const f = this.flushes.get(deviceId)
    if (!f) return
    if (f.timer) clearTimeout(f.timer)
    this.flushes.delete(deviceId)
  }

  /**
   * Sends the backlog in pages and pauses while the machine's socket still holds FLUSH_LOW_WATER bytes: a
   * long-offline machine catches up at its own pace instead of being cut off as too slow, again and again.
   */
  private continueFlush(deviceId: string, f: Flush): void {
    f.timer = undefined
    if (this.flushes.get(deviceId) !== f) return
    if (this.core.closed || this.db.isClosed || this.core.devices.get(deviceId) !== f.conn) {
      this.flushes.delete(deviceId)
      return
    }
    const now = this.core.now()
    const handles = this.core.handleLookup()
    const sent: string[] = []
    try {
      for (;;) {
        if (this.core.devices.get(deviceId) !== f.conn) {
          this.flushes.delete(deviceId)
          return
        }
        if (f.conn.bufferedAmount >= FLUSH_LOW_WATER) {
          f.timer = setTimeout(() => this.continueFlush(deviceId, f), FLUSH_WAIT_MS)
          f.timer.unref()
          return
        }
        const page = this.db.listUndeliveredPage(deviceId, f.opts, f.cursor, FLUSH_PAGE)
        let complete = page.length < FLUSH_PAGE
        for (const m of page) {
          if (f.conn.bufferedAmount >= FLUSH_LOW_WATER) {
            complete = false
            break
          }
          f.cursor = { receivedAt: m.receivedAt, rowid: m.rowid }
          if (this.isHeld(m.envelope.from.kind, m.roomStatus)) continue
          const room = { kind: m.roomKind, topic: m.roomTopic }
          f.conn.send(this.deliverFrame(m, room, handles, m.recipients))
          this.db.markSent(m.envelope.id, deviceId, now)
          sent.push(m.envelope.id)
        }
        if (!complete) continue
        if (!f.again) {
          this.flushes.delete(deviceId)
          return
        }
        f.opts = f.again
        f.again = undefined
        f.cursor = undefined
      }
    } catch (e) {
      this.flushes.delete(deviceId)
      this.core.log.error('backlog flush failed', {
        deviceId,
        error: e instanceof Error ? e.message : String(e),
      })
    } finally {
      this.core.pushDelivery(sent)
    }
  }
}

function mergeFlushOpts(a: FlushOpts, b: FlushOpts): FlushOpts {
  if (!a.onlyUnsent || !b.onlyUnsent) return { onlyUnsent: false }
  if (a.roomId !== undefined && a.roomId === b.roomId) return a
  return { onlyUnsent: true }
}
