import { verifyObject } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { newMessageId, newRoomId } from '../shared/ids'
import { DEFAULTS, LIMITS } from '../shared/limits'
import { type Envelope, type Meeting, type Principal, type Target, TEAM_ROOM_ID } from '../shared/protocol'
import { cleanMultiline } from '../shared/text'
import type { HubCore } from './core'
import { type AgentRow, partyPath, type RoomRow, type StoredMessage } from './db'
import { giveUpOldestMail } from './db-give-up'
import type { Dispatched } from './delivery'
import { OPERATOR_ONLY } from './links'
import { AmountWindow, SlidingWindowLimiter } from './ratelimit'
import { isTeamRoom } from './team'
import { handleList } from './views'

/** One "queue full" toast per agent per this long. */
const QUEUE_NOTICE_MS = 10 * 60_000
/** Old messages deleted per batch (a few batches per housekeeping run). */
const PRUNE_BATCH = 5000

export interface SendResult extends Dispatched {
  meeting?: Meeting
}

/** What the operator may add to a message. */
export interface SayOptions {
  /** Team chat: the agents that get it. */
  recipients?: readonly string[]
  replyTo?: string
}

/** The room and the readers of a message the operator is about to send. */
interface Audience {
  to: Target
  room: RoomRow
  recipients: AgentRow[]
}

const dmKey = (a: string, b: string): string => [`agent:${a}`, `agent:${b}`].sort().join('|')

const err = (code: ConstructorParameters<typeof OfficematesError>[0], message: string) =>
  new OfficematesError(code, message)

/** Who may say what to whom, and storing it. Delivery takes it from there. */
export class Messaging {
  private readonly rate = new SlidingWindowLimiter([
    { windowMs: 60_000, max: DEFAULTS.RATE_PER_AGENT_PER_MINUTE },
  ])
  private readonly deviceRate = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }])
  private readonly bytesPerMinute = new AmountWindow(60_000)
  private readonly bytesPerDay = new AmountWindow(24 * 60 * 60_000)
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

  /** Text a machine's agents, or one linked app, may store on the hub, per minute and per day. */
  private checkBytes(agent: AgentRow, bytes: number, now: number): void {
    const [, party] = partyPath(this.core.links.partyOf(agent))
    const { deviceMessageBytesPerMinute: perMinute, deviceMessageBytesPerDay: perDay } = this.core.limits
    const wait = Math.max(
      this.bytesPerMinute.retryAfter(party, bytes, perMinute, now),
      this.bytesPerDay.retryAfter(party, bytes, perDay, now),
    )
    if (wait !== 0) {
      throw new OfficematesError(
        'rate_limited',
        'slow down: the agents on this computer sent too much text recently; share long content as an artifact',
        wait > 0 ? { retryAfterMs: wait } : {},
      )
    }
  }

  private countBytes(agent: AgentRow, bytes: number, now: number): void {
    const [, party] = partyPath(this.core.links.partyOf(agent))
    this.bytesPerMinute.add(party, bytes, now)
    this.bytesPerDay.add(party, bytes, now)
  }

  /**
   * Message budget of the agent (policy.rate.perAgentPerMinute) and of its whole machine (limits): a
   * machine registers as many agents as it likes.
   */
  checkRate(agent: AgentRow, now: number): void {
    const { party, max, deviceMax, mine, machine } = this.rateOf(agent)
    const waitAgent = this.rate.retryAfter(agent.id, now, mine)
    const waitDevice = this.deviceRate.retryAfter(party, now, machine)
    if (waitAgent > 0 || waitDevice > 0) {
      const message =
        waitAgent > 0
          ? `slow down: at most ${max} messages per minute`
          : `slow down: the agents on this computer may send at most ${deviceMax} messages per minute together`
      throw new OfficematesError('rate_limited', message, { retryAfterMs: Math.max(waitAgent, waitDevice) })
    }
  }

  /** What `checkRate` lets through counts as a message. */
  countMessage(agent: AgentRow, now: number): void {
    const { party, mine, machine } = this.rateOf(agent)
    this.rate.hit(agent.id, now, mine)
    this.deviceRate.hit(party, now, machine)
  }

  private rateOf(agent: AgentRow) {
    const [, party] = partyPath(this.core.links.partyOf(agent))
    const max = this.core.policy.settings.rate.perAgentPerMinute
    const deviceMax = this.core.limits.deviceMessagesPerMinute
    const mine = [{ windowMs: 60_000, max }]
    const machine = [{ windowMs: 60_000, max: deviceMax }]
    return { party, max, deviceMax, mine, machine }
  }

  /** Whether the agent may send that much text now; throws the reason when it may not. */
  checkBudget(agent: AgentRow, bytes: number, now: number): void {
    this.checkRate(agent, now)
    this.checkBytes(agent, bytes, now)
  }

  // ---------- agent messages ----------

  agentSend(deviceId: string, env: Envelope, now: number): SendResult {
    const db = this.db
    if (env.from.kind !== 'agent') throw err('forbidden', 'computers can only send as their own agents')
    if (env.from.deviceId !== deviceId) throw err('forbidden', 'from.deviceId does not match this computer')
    const sender = this.core.directory.ownAgent(deviceId, env.from.agentId)
    if (env.type === 'system') throw err('forbidden', 'system messages come from the office only')
    if (Math.abs(now - env.ts) > LIMITS.CLOCK_SKEW_MS) {
      throw err('bad_request', 'message timestamp is outside the allowed window (check the clock)')
    }
    const device = db.getDevice(deviceId)
    if (device?.status !== 'approved') throw err('forbidden', 'computer is not approved')
    if (!verifyObject(device.publicKey, env)) throw err('forbidden', 'invalid envelope signature')
    if (db.messageExists(env.id)) throw err('conflict', 'duplicate message id (replay rejected)')
    this.checkReply(env, sender)
    this.checkArtifactRef(env)
    const target = this.resolveTarget(env, sender)
    const bytes = Buffer.byteLength(env.text)
    this.checkBudget(sender, bytes, now)
    this.countMessage(sender, now)
    this.countBytes(sender, bytes, now)
    // The DM room is created only once the message is known to go through.
    const { room, recipients } =
      target.kind === 'dm'
        ? { room: this.dmRoom(env.from, sender.id, target.peer.id, now), recipients: [target.peer] }
        : target
    const stored = this.store(env, room, recipients, now)
    const result = this.core.delivery.dispatch(stored, room, recipients, now)
    const meeting = this.core.meetings.afterAgentMessage(room.id, now)
    return meeting ? { ...result, meeting } : result
  }

  private checkReply(env: Envelope, sender: AgentRow): void {
    if (env.type === 'answer' && !env.replyTo) throw err('bad_request', 'an answer needs replyTo')
    if (!env.replyTo) return
    const original = this.db.getMessage(env.replyTo)
    if (!original) throw err('not_found', 'replyTo refers to an unknown message')
    const inTeamChat = env.to.kind === 'room' && isTeamRoom(env.to.roomId)
    if (env.type !== 'answer' && !inTeamChat) return
    if (this.db.hasDelivery(env.replyTo, sender.id)) return
    // The operator sees every message, so a reply in the team chat to somebody else's would mislead them.
    if (inTeamChat) throw err('forbidden', 'you can only answer messages sent to you')
    if (original.roomId === null || !this.db.wasMember(original.roomId, 'agent', sender.id)) {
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
      const peer = this.core.directory.liveAgent(to.agentId)
      this.requirePeerTalk(sender, [peer])
      return { kind: 'dm', peer }
    }
    const room = this.db.getRoom(to.roomId)
    if (!room) throw err('not_found', 'unknown meeting')
    // Every agent may write to the operator; the other agents never get it.
    if (isTeamRoom(room.id)) return { kind: 'room', room, recipients: [] }
    if (room.kind === 'dm') {
      if (!this.db.isActiveMember(room.id, 'agent', sender.id)) throw err('not_found', 'unknown meeting')
    } else {
      if (room.status === 'ended') throw err('conflict', 'this meeting has ended')
      if (!this.db.isActiveMember(room.id, 'agent', sender.id)) {
        throw err('forbidden', 'you are not in this meeting (join it first)')
      }
    }
    const recipients = this.db.activeMemberAgents(room.id).filter((a) => a.id !== sender.id)
    this.requirePeerTalk(sender, recipients)
    return { kind: 'room', room, recipients }
  }

  /** Nothing gates what a linked app does with other agents' words, so it gets none until the operator says so. */
  private requirePeerTalk(sender: AgentRow, recipients: readonly AgentRow[]): void {
    if (this.core.links.isOperatorOnly(sender)) throw err('forbidden', 'you can only talk with the operator')
    if (recipients.some((r) => this.core.links.isOperatorOnly(r))) throw err('forbidden', OPERATOR_ONLY)
  }

  /** The room of two agents, created on first use. */
  private dmRoom(createdBy: Principal, a: string, b: string, now: number): RoomRow {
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
      this.db.joinRoom(room.id, 'agent', a, now)
      this.db.joinRoom(room.id, 'agent', b, now)
    })
    return room
  }

  // ---------- hub-originated messages ----------

  operatorSay(target: Target, rawText: string, now: number, opts: SayOptions = {}): StoredMessage {
    // Pasted text may carry terminal escapes or CRLF; the hub signs this one itself, so it cleans it.
    const text = cleanMultiline(rawText, LIMITS.TEXT_MAX)
    if (!text.trim()) throw err('bad_request', 'the message is empty')
    const { to, room, recipients } = this.audience(target, opts.recipients)
    const answers = opts.replyTo !== undefined && this.asksOperator(opts.replyTo, recipients)
    const { operatorId } = this.core.identity
    // Operators join a meeting by speaking in it.
    if (room.kind === 'meeting') this.db.joinRoom(room.id, 'operator', operatorId, now)
    const env = this.core.signEnvelope({
      v: 1,
      id: newMessageId(now),
      ts: now,
      from: { kind: 'operator', operatorId },
      to,
      type: answers ? 'answer' : 'chat',
      ...(opts.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
      text,
    })
    const stored = this.store(env, room, recipients, now)
    this.core.delivery.dispatch(stored, room, recipients, now)
    if (room.kind === 'meeting') {
      const updated = this.db.getRoom(room.id)
      if (updated) this.core.broadcastMeeting(updated)
    }
    return stored
  }

  private audience(target: Target, picked: readonly string[] | undefined): Audience {
    if (target.kind === 'agent') {
      if (picked) throw err('bad_request', 'recipients go with a message to the team chat only')
      return this.teamAudience([target.agentId])
    }
    if (isTeamRoom(target.roomId)) {
      if (!picked?.length) throw err('bad_request', 'pick at least one agent for this message')
      return this.teamAudience(picked)
    }
    if (picked)
      throw err('bad_request', 'a message to a meeting goes to everyone in it, not to picked agents')
    const room = this.db.getRoom(target.roomId)
    if (room?.kind !== 'meeting') throw err('not_found', 'unknown meeting')
    if (room.status === 'ended') throw err('conflict', 'this meeting has ended')
    return { to: target, room, recipients: this.db.activeMemberAgents(room.id) }
  }

  /** All or nothing: a message that reaches some of the picked agents only would look sent to all. */
  private teamAudience(picked: readonly string[]): Audience {
    const { found, missing } = this.core.directory.liveAgents(picked)
    if (missing.length > 0) {
      const names = handleList(missing, this.core.handleLookup(), 300)
      throw err(
        'not_found',
        `Not sent: ${names} ${missing.length === 1 ? 'is' : 'are'} not in the office any more.`,
      )
    }
    return { to: { kind: 'room', roomId: TEAM_ROOM_ID }, room: this.teamRoom(), recipients: found }
  }

  private teamRoom(): RoomRow {
    const room = this.db.getRoom(TEAM_ROOM_ID)
    if (!room) throw new Error('the team chat has no room in the database')
    return room
  }

  /** The message is a question one of these agents is waiting on, so what the operator says answers it. */
  private asksOperator(replyTo: string, recipients: readonly AgentRow[]): boolean {
    const original = this.db.getMessage(replyTo)?.envelope
    if (!original) throw err('not_found', 'The message you are replying to is not in the office any more.')
    const { from } = original
    return original.type === 'ask' && from.kind === 'agent' && recipients.some((r) => r.id === from.agentId)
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
    this.core.delivery.dispatch(stored, room, recipients, now)
    return stored
  }

  // ---------- storage ----------

  private store(env: Envelope, room: RoomRow, recipients: AgentRow[], now: number): StoredMessage {
    const countsAsTurn = env.from.kind === 'agent' && room.kind === 'meeting'
    const cap = this.core.limits.queuedPerAgent
    const dropped = new Map<string, string[]>()
    this.db.tx(() => {
      this.db.insertMessage(env, room.id, now)
      for (const r of recipients) this.db.insertDelivery(env.id, r, now, isTeamRoom(room.id))
      this.db.recordRoomMessage(room.id, now, countsAsTurn)
      // A queue that only grows (a machine away for long, a flood) is cut from its oldest end.
      for (const r of recipients) {
        const over = this.db.countOpenDeliveries(r.id) - cap
        if (over > 0) dropped.set(r.id, giveUpOldestMail(this.db, r.id, over, now))
      }
    })
    for (const [agentId, ids] of dropped) this.queueFull(agentId, ids, now)
    return { envelope: env, roomId: room.id, receivedAt: now }
  }

  private queueFull(agentId: string, ids: readonly string[], now: number): void {
    this.core.delivery.publish(ids)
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
    this.system(
      this.teamRoom(),
      { kind: 'agent', agentId },
      `Older messages to you were given up unread: more than ${cap} were waiting for you. Ask colleagues to send again what still matters.`,
      [agent],
      now,
    )
  }
}
