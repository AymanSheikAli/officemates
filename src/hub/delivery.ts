import {
  type DeliveryStatus,
  type HubToDeviceFrame,
  type HubToUiFrame,
  type MessageRecipient,
  type Principal,
  RECIPIENTS_MAX,
} from '../shared/protocol'
import { CHAT_VERSION, isAtLeast } from '../shared/version'
import type { DeviceConn, HubCore } from './core'
import type { AgentRow, DeliveryCursor, RoomRow, RoomStatus, StalledDelivery, StoredMessage } from './db'
import { giveUpDeviceQueue } from './db-give-up'
import { markRead } from './db-links'
import { isTeamRoom } from './team'
import {
  deliveryStatus,
  type HandleLookup,
  handleList,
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
/** Longest `msg.deliver.ui.toLabel` the protocol allows. */
const TO_LABEL_MAX = 400

/** Only the operator's own messages in the team chat have more than one reader who should know of the others. */
function isOperatorTeamMessage(m: StoredMessage): boolean {
  return m.envelope.from.kind === 'operator' && isTeamRoom(m.roomId)
}

interface FlushOpts {
  onlyUnsent: boolean
  roomId?: string
}

type DeliverFrame = Extract<HubToDeviceFrame, { t: 'msg.deliver' }>

export interface Dispatched {
  /** Recipient agents whose machine got the message now. */
  deliveredTo: number
  /** Recipient agents it is stored for (machine offline, or held by a pause). */
  queued: number
}

/** A message on its way out, with what the receiving side is told about it. */
interface Outgoing {
  message: StoredMessage
  room: RoomInfo
  /** Every recipient, on all machines. */
  everyone: readonly string[]
}

export interface DeliveryProgress {
  delivery?: DeliveryStatus
  recipients?: MessageRecipient[]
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

/** Gets stored messages to the machines, at least once, and tells the browsers how far each one is. */
export class Delivery {
  private readonly flushes = new Map<string, Flush>()

  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  /**
   * While the hub is paused nothing reaches the agents: colleague messages, the operator's own messages
   * (whoever holds an operator session cannot steer agents through a pause) and hub notices, which can
   * carry agent-written agendas and summaries. A room paused by the loop brake holds agent messages only.
   */
  isHeld(fromKind: Principal['kind'], roomStatus: RoomStatus | null): boolean {
    return this.core.policy.paused || (fromKind === 'agent' && roomStatus === 'paused')
  }

  /** Pushes a stored message to its recipients' machines, where nothing holds it back, and to the browsers. */
  dispatch(m: StoredMessage, room: RoomRow, recipients: AgentRow[], now: number): Dispatched {
    const handles = this.core.handleLookup()
    const info: RoomInfo = { kind: room.kind, topic: room.topic }
    const held = this.isHeld(m.envelope.from.kind, room.status)
    const reached = new Set<string>()
    if (!held) {
      const out: Outgoing = { message: m, room: info, everyone: recipients.map((r) => r.id) }
      for (const deviceId of new Set(recipients.map((r) => r.deviceId))) {
        const local = recipients.filter((r) => r.deviceId === deviceId).map((r) => r.id)
        if (this.push(deviceId, out, local, handles, now)) reached.add(deviceId)
      }
    }
    const deliveredTo = recipients.filter((r) => reached.has(r.deviceId)).length
    const status = deliveryStatus({
      recipients: recipients.length,
      delivered: deliveredTo,
      acked: 0,
      stalled: 0,
    })
    this.core.toUis({
      t: 'message',
      message: uiMessage(m, info, handles, {
        ...(status ? { delivery: status } : {}),
        recipients: recipients.map((r) => ({
          agentId: r.id,
          state: reached.has(r.deviceId) ? 'delivered' : 'queued',
        })),
      }),
    })
    return { deliveredTo, queued: recipients.length - deliveredTo }
  }

  /** Sends a new message to one machine: one frame, the daemon fans out to its agents. False when offline. */
  private push(
    deviceId: string,
    out: Outgoing,
    local: readonly string[],
    handles: HandleLookup,
    now: number,
  ): boolean {
    const m = out.message
    // A machine that is catching up on a backlog gets this one in order after it, from the flush.
    if (this.flushCovers(deviceId, m.roomId, m.receivedAt)) return true
    const conn = this.core.devices.get(deviceId)
    if (!conn) return false
    this.db.markSent(m.envelope.id, deviceId, now)
    conn.send(this.deliverFrame(conn, out, local, handles))
    return true
  }

  private deliverFrame(
    conn: DeviceConn,
    { message: m, room, everyone }: Outgoing,
    local: readonly string[],
    handles: HandleLookup,
  ): HubToDeviceFrame {
    // Recipients come from the delivery records: the machine needs no copy of the meeting to fan out (a
    // meeting may have started and ended while it was away).
    const frame: DeliverFrame = {
      t: 'msg.deliver',
      envelope: m.envelope,
      ui: { fromLabel: principalLabel(m.envelope.from, handles).slice(0, 120) },
      recipients: [...new Set(local)].slice(0, 1000),
    }
    const topic = roomTopicOf(room)
    if (topic !== undefined) frame.ui.roomTopic = topic
    if (everyone.length > 1 && isOperatorTeamMessage(m) && isAtLeast(conn.info.version, CHAT_VERSION)) {
      frame.ui.toLabel = handleList(everyone, handles, TO_LABEL_MAX)
    }
    if (m.envelope.from.kind === 'agent') {
      // Lets receivers pin (TOFU) and verify the sender's device key.
      const key = this.db.getDevice(m.envelope.from.deviceId)?.publicKey
      if (key) frame.senderPublicKey = key
    }
    return frame
  }

  /** Tells the browsers how far these messages are now. */
  publish(messageIds: readonly string[]): void {
    if (messageIds.length === 0 || this.core.uis.size === 0) return
    for (const [id, progress] of this.progressOf([...new Set(messageIds)])) {
      if (!progress.delivery) continue
      const frame: HubToUiFrame = { t: 'message.delivery', id, delivery: progress.delivery }
      if (progress.recipients) frame.recipients = progress.recipients
      this.core.toUis(frame)
    }
  }

  /** Delivery counts of each message, and on the operator's own messages every recipient. */
  progressOf(messageIds: readonly string[]): Map<string, DeliveryProgress> {
    const out = new Map<string, DeliveryProgress>()
    const recipients = this.db.operatorRecipients(messageIds, RECIPIENTS_MAX)
    for (const [id, counts] of this.db.deliveryCounts(messageIds)) {
      const progress: DeliveryProgress = {}
      const delivery = deliveryStatus(counts)
      if (delivery) progress.delivery = delivery
      const list = recipients.get(id)
      if (list) progress.recipients = list
      out.set(id, progress)
    }
    return out
  }

  /** Operator action: give up everything still queued for a machine. Returns the number of messages. */
  clearQueue(deviceId: string, actor: string): number {
    this.core.directory.requireRealMachine(deviceId)
    const messages = this.giveUpQueue(deviceId, this.core.now())
    this.core.audit(actor, 'device.clear_queue', deviceId, { messages })
    return messages
  }

  /** Everything still queued for the machine will never be delivered. Returns the number of messages. */
  giveUpQueue(deviceId: string, now: number): number {
    this.cancelFlush(deviceId)
    const ids = giveUpDeviceQueue(this.db, deviceId, now)
    this.publish(ids.slice(0, 500))
    return ids.length
  }

  ack(deviceId: string, ids: readonly string[], now: number): void {
    if (ids.length === 0) return
    this.db.tx(() => {
      for (const id of ids) this.db.ackDelivery(id, deviceId, now)
    })
    this.publish(ids)
  }

  /** A linked app has read these messages; there is no machine to acknowledge them for it. */
  markRead(agentId: string, ids: readonly string[], now: number): void {
    markRead(this.db, agentId, ids, now)
    this.publish(ids)
  }

  /** 5 s ticker: deliveries that just passed STALL_MS are flagged once and the operator gets one toast. */
  checkStalled(now: number): void {
    const stalled = this.db.markStalledDeliveries(now - STALL_MS, now, this.core.policy.paused)
    if (stalled.length === 0) return
    this.publish(stalled.map((d) => d.messageId))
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
        why = `${this.db.getDevice(deviceId)?.name ?? 'its computer'} is offline`
      else if (this.db.getAgent(agentId)?.online === false) why = 'the agent is not running'
      parts.push(`${what} (${why})`)
    }
    const shown = parts.slice(0, 3).join('; ')
    const more = parts.length > 3 ? `; and ${parts.length - 3} more` : ''
    return `Undelivered for more than ${STALL_MS / 60_000} minutes: ${shown}${more}.`
  }

  /** On (re)connect: everything still unacknowledged for the device, except what a pause holds. */
  redeliver(deviceId: string): void {
    this.cancelFlush(deviceId)
    this.startFlush(deviceId, { onlyUnsent: false })
  }

  /** After a pause lifts: push what was held, to every connected machine. */
  flushHeld(roomId?: string): void {
    for (const deviceId of this.db.devicesWithUnsent(roomId)) {
      this.startFlush(deviceId, roomId === undefined ? { onlyUnsent: true } : { onlyUnsent: true, roomId })
    }
  }

  /** A running flush will reach this new message (same room filter, not behind its cursor). */
  private flushCovers(deviceId: string, roomId: string | null, receivedAt: number): boolean {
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
        const everyone = this.db.operatorRecipients(
          page.filter(isOperatorTeamMessage).map((m) => m.envelope.id),
          RECIPIENTS_MAX,
        )
        let complete = page.length < FLUSH_PAGE
        for (const m of page) {
          if (f.conn.bufferedAmount >= FLUSH_LOW_WATER) {
            complete = false
            break
          }
          f.cursor = { receivedAt: m.receivedAt, rowid: m.rowid }
          if (this.isHeld(m.envelope.from.kind, m.roomStatus)) continue
          const out: Outgoing = {
            message: m,
            room: { kind: m.roomKind, topic: m.roomTopic },
            everyone: everyone.get(m.envelope.id)?.map((r) => r.agentId) ?? m.recipients,
          }
          f.conn.send(this.deliverFrame(f.conn, out, m.recipients, handles))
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
      this.publish(sent)
    }
  }
}

function mergeFlushOpts(a: FlushOpts, b: FlushOpts): FlushOpts {
  if (!a.onlyUnsent || !b.onlyUnsent) return { onlyUnsent: false }
  if (a.roomId !== undefined && a.roomId === b.roomId) return a
  return { onlyUnsent: true }
}
