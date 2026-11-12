import { OfficematesError } from '../shared/errors'
import { newRoomId } from '../shared/ids'
import type { Meeting, Target } from '../shared/protocol'
import { detectLoop, nameTokens, timeBrake, turnBrake } from './brakes'
import type { HubCore } from './core'
import type { AgentRow, MeetingEndReason, RoomRow } from './db'

/** A DM pair caught looping gets this long to cool down before their messages flow again. */
export const DM_LOOP_PAUSE_MS = 5 * 60_000
const LOOP_HISTORY = 30

export const LOOP_PAUSE_TEXT =
  'Paused by Officemates: this looks like a loop. Only reply if you have new information.'

export class Meetings {
  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  private requireMeeting(meetingId: string): RoomRow {
    const room = this.db.getRoom(meetingId)
    if (room?.kind !== 'meeting') throw new OfficematesError('not_found', 'unknown meeting')
    return room
  }

  private reload(room: RoomRow): RoomRow {
    return this.db.getRoom(room.id) ?? room
  }

  private roomTarget(room: RoomRow): Target {
    return { kind: 'room', roomId: room.id }
  }

  // ---------- lifecycle ----------

  start(
    deviceId: string,
    by: string,
    topic: string,
    agenda: string | undefined,
    invite: readonly string[],
    now: number,
  ): Meeting {
    const creator = this.core.directory.ownAgent(deviceId, by)
    const cleanTopic = topic.trim()
    if (!cleanTopic) throw new OfficematesError('bad_request', 'a meeting needs a topic')
    const invitees: AgentRow[] = []
    const missing: string[] = []
    for (const id of new Set(invite)) {
      if (id === creator.id) continue
      try {
        invitees.push(this.core.directory.liveAgent(id))
      } catch {
        missing.push(id)
      }
    }
    if (missing.length > 0) throw new OfficematesError('not_found', `unknown agent(s): ${missing.join(', ')}`)
    // Open meetings are in every welcome and snapshot: one agent or machine cannot pile them up.
    const { openMeetingsPerAgent, openMeetingsPerDevice } = this.core.limits
    if (this.db.countOpenMeetingsBy({ agentId: creator.id }) >= openMeetingsPerAgent) {
      throw new OfficematesError(
        'conflict',
        `you already host ${openMeetingsPerAgent} open meetings; end one before starting another`,
      )
    }
    if (this.db.countOpenMeetingsBy({ deviceId }) >= openMeetingsPerDevice) {
      throw new OfficematesError(
        'conflict',
        `agents on this machine already host ${openMeetingsPerDevice} open meetings; end one first`,
      )
    }
    this.core.messaging.rateCheck(creator, now)
    const limits = this.core.policy.settings.meeting
    const room: RoomRow = {
      id: newRoomId(now),
      kind: 'meeting',
      dmKey: null,
      topic: cleanTopic,
      agenda: agenda?.trim() || null,
      createdBy: { kind: 'agent', agentId: creator.id, deviceId },
      createdAt: now,
      status: 'active',
      turns: 0,
      maxTurns: limits.maxTurns,
      deadline: now + limits.maxMinutes * 60_000,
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
      this.db.joinRoom(room.id, 'agent', creator.id, now)
      for (const a of invitees) this.db.joinRoom(room.id, 'agent', a.id, now)
    })
    const meeting = this.core.broadcastMeeting(room)
    const host = this.core.handleOf(creator.id)
    // Agendas and summaries are agent-written: say whose words they are, so no reader takes them for the hub's.
    const agendaLine = room.agenda ? `\nAgenda (written by ${host}): ${room.agenda}` : ''
    for (const a of invitees) {
      this.core.messaging.system(
        room,
        { kind: 'agent', agentId: a.id },
        `${host} invited you to meeting '${cleanTopic}' (${room.id}). Join with join_meeting or just reply in it.${agendaLine}`,
        [a],
        now,
      )
    }
    return meeting
  }

  join(deviceId: string, meetingId: string, agentId: string, now: number): Meeting {
    const agent = this.core.directory.ownAgent(deviceId, agentId)
    const room = this.requireMeeting(meetingId)
    if (room.status === 'ended') throw new OfficematesError('conflict', 'this meeting has ended')
    if (this.db.isActiveMember(room.id, 'agent', agent.id)) return this.core.meetingView(room)
    this.db.joinRoom(room.id, 'agent', agent.id, now)
    return this.core.broadcastMeeting(this.reload(room))
  }

  leave(deviceId: string, meetingId: string, agentId: string, now: number): Meeting {
    const agent = this.core.directory.ownAgent(deviceId, agentId)
    const room = this.requireMeeting(meetingId)
    if (room.status === 'ended' || !this.db.leaveRoom(room.id, 'agent', agent.id, now)) {
      return this.core.meetingView(room)
    }
    if (this.db.activeMemberAgents(room.id).length === 0) {
      return this.end(this.reload(room), 'ended', now, {
        notice: `Meeting '${room.topic}' ended: ${this.core.handleOf(agent.id)} left and nobody else is in it.`,
      })
    }
    return this.core.broadcastMeeting(this.reload(room))
  }

  endByAgent(
    deviceId: string,
    meetingId: string,
    by: string,
    summary: string | undefined,
    now: number,
  ): Meeting {
    const agent = this.core.directory.ownAgent(deviceId, by)
    const room = this.requireMeeting(meetingId)
    if (room.status === 'ended') return this.core.meetingView(room)
    if (!this.db.wasMember(room.id, 'agent', agent.id)) {
      throw new OfficematesError('forbidden', 'only members can end a meeting')
    }
    const opts: { by: string; summary?: string } = { by: this.core.handleOf(agent.id) }
    if (summary?.trim()) opts.summary = summary.trim()
    return this.end(room, 'ended', now, opts)
  }

  endByOperator(meetingId: string, now: number): Meeting {
    const room = this.requireMeeting(meetingId)
    if (room.status === 'ended') return this.core.meetingView(room)
    this.core.audit('operator', 'meeting.end', room.id, { topic: room.topic })
    return this.end(room, 'operator', now)
  }

  /** Lifts a brake pause. Held messages go out first, then the notice. */
  resume(roomId: string, now: number): Meeting | undefined {
    const room = this.db.getRoom(roomId)
    if (!room) throw new OfficematesError('not_found', 'unknown meeting')
    if (room.status !== 'paused') throw new OfficematesError('conflict', 'this meeting is not paused')
    this.db.resumeRoom(room.id, now)
    this.core.messaging.flushHeld(now, room.id)
    if (room.kind !== 'meeting') return undefined
    this.core.audit('operator', 'meeting.resume', room.id, { topic: room.topic })
    const resumed = this.reload(room)
    this.core.messaging.system(
      resumed,
      this.roomTarget(resumed),
      'The operator resumed this meeting.',
      this.db.activeMemberAgents(room.id),
      now,
    )
    return this.core.broadcastMeeting(this.reload(room))
  }

  /** Closes a meeting: members get a notice, messages held by a loop pause are dropped. */
  end(
    room: RoomRow,
    reason: MeetingEndReason,
    now: number,
    opts: { by?: string; summary?: string; notice?: string } = {},
  ): Meeting {
    if (room.status === 'ended') return this.core.meetingView(room)
    const notice = opts.notice ?? this.endNotice(room, reason, opts.by, opts.summary)
    this.core.messaging.system(room, this.roomTarget(room), notice, this.db.activeMemberAgents(room.id), now)
    this.db.endRoom(room.id, now, reason, opts.summary ?? null)
    if (room.status === 'paused' && room.pausedAt !== null)
      this.db.dropHeldDeliveries(room.id, room.pausedAt, now)
    return this.core.broadcastMeeting(this.reload(room))
  }

  private endNotice(room: RoomRow, reason: MeetingEndReason, by?: string, summary?: string): string {
    const name = `Meeting '${room.topic ?? room.id}'`
    switch (reason) {
      case 'ended':
        return `${name} was ended by ${by ?? 'a member'}.${summary ? `\nSummary (written by ${by ?? 'a member'}): ${summary}` : ''}`
      case 'max-turns':
        return `${name} ended: the turn limit (${room.maxTurns}) was reached.`
      case 'max-duration':
        return `${name} ended: the time limit (${Math.round((room.deadline - room.createdAt) / 60_000)} minutes) was reached.`
      case 'idle':
        return `${name} ended: no messages for ${this.core.policy.settings.meeting.idleMinutes} minutes.`
      case 'loop':
        return `${name} ended by Officemates: the conversation kept looping.`
      case 'operator':
        return `${name} was ended by the operator.`
    }
  }

  // ---------- brakes ----------

  /** Runs after every agent message: turn limit, wrap-up warning, loop detector. */
  afterAgentMessage(roomId: string, now: number): Meeting | undefined {
    const room = this.db.getRoom(roomId)
    if (!room) return undefined
    if (room.kind === 'dm') {
      this.checkLoop(room, now)
      return undefined
    }
    if (room.status === 'ended') return this.core.meetingView(room)
    const brake = turnBrake(room.turns, room.maxTurns, room.warned)
    if (brake === 'end') return this.end(room, 'max-turns', now)
    if (brake === 'warn') {
      this.db.setRoomWarned(room.id)
      const left = room.maxTurns - room.turns
      this.core.messaging.system(
        room,
        this.roomTarget(room),
        `Wrap up: ${left} turn${left === 1 ? '' : 's'} left`,
        this.db.activeMemberAgents(room.id),
        now,
      )
    }
    const afterLoop = this.checkLoop(this.reload(room), now)
    return afterLoop ?? this.core.broadcastMeeting(this.reload(room))
  }

  /** Returns the meeting when the loop brake changed it (already broadcast). */
  private checkLoop(room: RoomRow, now: number): Meeting | undefined {
    if (room.status === 'ended') return undefined
    const history = this.db.recentAgentMessages(room.id, room.loopFloor, LOOP_HISTORY)
    if (!detectLoop(history, this.memberNameTokens(room))) return undefined
    if (room.status === 'paused') {
      // Still looping while paused: a meeting ends; a DM pair just stays held.
      return room.kind === 'meeting' ? this.end(room, 'loop', now) : undefined
    }
    this.db.pauseRoom(room.id, now)
    const paused = this.reload(room)
    const members = this.db.activeMemberAgents(room.id)
    if (room.kind === 'meeting') {
      this.core.messaging.system(paused, this.roomTarget(paused), LOOP_PAUSE_TEXT, members, now)
      this.core.toast('warn', `Paused meeting '${room.topic}': this looks like a loop.`)
      return this.core.broadcastMeeting(this.reload(room))
    }
    for (const a of members) {
      this.core.messaging.system(paused, { kind: 'agent', agentId: a.id }, LOOP_PAUSE_TEXT, [a], now)
    }
    const who = members.map((a) => this.core.handleOf(a.id)).join(' and ')
    this.core.toast(
      'warn',
      `Paused a loop between ${who || 'two agents'} for ${DM_LOOP_PAUSE_MS / 60_000} minutes.`,
    )
    return undefined
  }

  private memberNameTokens(room: RoomRow): Set<string> {
    const names: string[] = []
    for (const m of this.db.listMembers(room.id)) {
      if (m.kind === 'agent') names.push(this.core.handleOf(m.id))
    }
    return nameTokens(names)
  }

  /** 5 s ticker: meeting deadlines, idle meetings, cooled-down DM pauses. */
  checkTimers(now: number): void {
    const idleMs = this.core.policy.settings.meeting.idleMinutes * 60_000
    for (const room of this.db.listOpenMeetings()) {
      const reason = timeBrake(room, now, idleMs)
      if (reason) this.end(room, reason, now)
    }
    for (const room of this.db.listPausedDmRooms()) {
      if ((room.pausedAt ?? 0) + DM_LOOP_PAUSE_MS <= now) {
        this.db.resumeRoom(room.id, now)
        this.core.messaging.flushHeld(now, room.id)
      }
    }
  }
}
