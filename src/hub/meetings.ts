import { OfficematesError } from '../shared/errors'
import { newRoomId } from '../shared/ids'
import { isOperatorName } from '../shared/operator-name'
import type { Meeting, Principal, Target } from '../shared/protocol'
import { detectLoop, nameTokens, timeBrake, turnBrake } from './brakes'
import type { HubCore } from './core'
import type { AgentRow, MeetingEndReason, RoomRow } from './db'
import { giveUpHeld } from './db-give-up'
import { isTeamRoom } from './team'

/** A DM pair caught looping gets this long to cool down before their messages flow again. */
export const DM_LOOP_PAUSE_MS = 5 * 60_000
const LOOP_HISTORY = 30

export const LOOP_PAUSE_TEXT =
  'Paused by Officemates: this looks like a loop. Only reply if you have new information.'

/** Meetings the operator may have open at once: open ones are in every welcome and snapshot. */
export const OPERATOR_MEETINGS_MAX = 20

type Host = Extract<Principal, { kind: 'agent' | 'operator' }>

interface MeetingPlan {
  topic: string
  agenda: string | undefined
  invitees: AgentRow[]
}

function requireTopic(raw: string): string {
  const topic = raw.trim()
  if (!topic) throw new OfficematesError('bad_request', 'a meeting needs a topic')
  // Agents write to a meeting by its topic. What they send to one of these names goes to the operator.
  if (isOperatorName(topic)) {
    throw new OfficematesError(
      'bad_request',
      `A meeting cannot be called '${topic}', because agents use that name for the operator. Pick another topic.`,
    )
  }
  return topic
}

/** `host` is the agent that started the meeting, undefined for the operator. */
function inviteText(room: RoomRow, host: string | undefined): string {
  // Who is invited is a member from the start, so there is nothing to join first.
  const how = `You are in it already. To speak in it, use the send tool with ${room.id} as the target.`
  // Agendas are not the hub's words: say whose they are, so no reader takes them for the hub's.
  const agenda = room.agenda ? `\nAgenda (written by ${host ?? 'the operator'}): ${room.agenda}` : ''
  return `${host ?? 'The operator'} invited you to meeting '${room.topic}' (${room.id}). ${how}${agenda}`
}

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
    this.requirePeerTalk(creator)
    const plan = { topic: requireTopic(topic), agenda, invitees: this.invitees(invite, creator.id) }
    // Open meetings are in every welcome and snapshot: one agent or machine cannot pile them up.
    const { openMeetingsPerAgent, openMeetingsPerDevice } = this.core.limits
    if (this.db.countOpenMeetingsBy({ agentId: creator.id }) >= openMeetingsPerAgent) {
      throw new OfficematesError(
        'conflict',
        `you already host ${openMeetingsPerAgent} open meetings; end one before starting another`,
      )
    }
    if (this.db.countOpenMeetingsBy(this.core.links.partyOf(creator)) >= openMeetingsPerDevice) {
      throw new OfficematesError(
        'conflict',
        `agents on this computer already host ${openMeetingsPerDevice} open meetings; end one first`,
      )
    }
    this.core.messaging.checkRate(creator, now)
    this.core.messaging.countMessage(creator, now)
    return this.open({ kind: 'agent', agentId: creator.id, deviceId }, plan, now)
  }

  /** The operator starts a meeting and is in it. Only the number of open ones is limited. */
  startByOperator(
    topic: string,
    agenda: string | undefined,
    invite: readonly string[],
    now: number,
  ): Meeting {
    const plan = { topic: requireTopic(topic), agenda, invitees: this.invitees(invite) }
    if (this.db.countOpenMeetingsBy('operator') >= OPERATOR_MEETINGS_MAX) {
      throw new OfficematesError(
        'conflict',
        `You already have ${OPERATOR_MEETINGS_MAX} open meetings. End one before you start another.`,
      )
    }
    const { operatorId } = this.core.identity
    const meeting = this.open({ kind: 'operator', operatorId }, plan, now)
    this.core.audit('operator', 'meeting.start', meeting.meetingId, {
      topic: plan.topic,
      invited: plan.invitees.map((a) => a.id),
    })
    return meeting
  }

  /** The invited agents without the host. One id that leads nowhere refuses the whole meeting. */
  private invitees(invite: readonly string[], hostId?: string): AgentRow[] {
    const { found, missing } = this.core.directory.liveAgents(invite.filter((id) => id !== hostId))
    if (missing.length > 0) throw new OfficematesError('not_found', `unknown agent(s): ${missing.join(', ')}`)
    for (const agent of found) this.requirePeerTalk(agent)
    return found
  }

  /** A meeting is a place where agents read each other. */
  private requirePeerTalk(agent: AgentRow): void {
    if (!this.core.links.isOperatorOnly(agent)) return
    throw new OfficematesError(
      'forbidden',
      `${this.core.handleOf(agent.id)} cannot be in a meeting: this agent only talks with the operator`,
    )
  }

  private open(createdBy: Host, plan: MeetingPlan, now: number): Meeting {
    const limits = this.core.policy.settings.meeting
    const room: RoomRow = {
      id: newRoomId(now),
      kind: 'meeting',
      dmKey: null,
      topic: plan.topic,
      agenda: plan.agenda?.trim() || null,
      createdBy,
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
      if (createdBy.kind === 'agent') this.db.joinRoom(room.id, 'agent', createdBy.agentId, now)
      else this.db.joinRoom(room.id, 'operator', createdBy.operatorId, now)
      for (const a of plan.invitees) this.db.joinRoom(room.id, 'agent', a.id, now)
    })
    const meeting = this.core.broadcastMeeting(room)
    const text = inviteText(
      room,
      createdBy.kind === 'agent' ? this.core.handleOf(createdBy.agentId) : undefined,
    )
    for (const a of plan.invitees) {
      this.core.messaging.system(room, { kind: 'agent', agentId: a.id }, text, [a], now)
    }
    return meeting
  }

  join(deviceId: string, meetingId: string, agentId: string, now: number): Meeting {
    const agent = this.core.directory.ownAgent(deviceId, agentId)
    const room = this.requireMeeting(meetingId)
    if (room.status === 'ended') throw new OfficematesError('conflict', 'this meeting has ended')
    if (this.db.isActiveMember(room.id, 'agent', agent.id)) return this.core.meetingView(room)
    this.requirePeerTalk(agent)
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
    // Ending sends every member a notice with the summary: only the host decides that (or the operator).
    const host = room.createdBy.kind === 'agent' ? room.createdBy.agentId : undefined
    if (host !== agent.id) {
      const who = host ? `the host (${this.core.handleOf(host)}) or the operator` : 'the operator'
      throw new OfficematesError(
        'forbidden',
        `only ${who} can end this meeting; leave it instead (meeting action=leave)`,
      )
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
    this.core.delivery.flushHeld(room.id)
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
    if (room.status === 'paused' && room.pausedAt !== null) {
      this.core.delivery.publish(giveUpHeld(this.db, room.id, room.pausedAt, now))
    }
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
    // The team chat has no brakes: the operator reads along.
    if (!room || isTeamRoom(room.id)) return undefined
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
        this.core.delivery.flushHeld(room.id)
      }
    }
  }
}
