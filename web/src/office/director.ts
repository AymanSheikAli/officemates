// Decides where every agent should be: its desk, a chair in the meeting room its live meeting was given,
// or outside (offline). Room and chair assignments are sticky so people never swap chairs mid-meeting.
// Pure: the renderer feeds it state and layout and turns placement changes into walks.

import type { AgentInfo, Meeting } from '../../../src/shared/protocol'
import type { OfficeState } from '../state/reducer'
import { activeAgentMembers, isPresent, liveMeetings } from '../state/selectors'
import { deskSeatId, type Layout, type Seat } from './layout'
import type { Vec2 } from './math'
import type { Spot } from './motion'

export interface Placement {
  spot: Spot | null
  where: 'desk' | 'meeting' | 'away'
  meetingId?: string
  room?: number
  /** Order within a group that moves together (meeting arrivals), used to stagger departures. */
  order: number
}

export const STAGGER = 0.42

export function toSpot(seat: Seat): Spot {
  return {
    id: seat.id,
    x: seat.x,
    y: seat.y,
    facing: seat.facing,
    approach: seat.approach,
    sit: seat.kind !== 'stand',
  }
}

export class Director {
  /** meetingId -> room index */
  readonly roomOf = new Map<string, number>()
  /** agentId -> seat id inside its meeting room */
  private readonly chairOf = new Map<string, string>()

  /** Live meetings keep their room; new ones take the lowest free room. Meetings beyond the rooms wait. */
  assignRooms(meetings: Meeting[], rooms: number): Map<string, number> {
    const live = new Set(meetings.map((m) => m.meetingId))
    for (const [id, r] of [...this.roomOf]) if (!live.has(id) || r >= rooms) this.roomOf.delete(id)
    const used = new Set(this.roomOf.values())
    for (const m of meetings) {
      if (this.roomOf.has(m.meetingId)) continue
      let r = 0
      while (used.has(r) && r < rooms) r++
      if (r >= rooms) continue
      this.roomOf.set(m.meetingId, r)
      used.add(r)
    }
    return this.roomOf
  }

  /** `positions` (where each agent is now) lets arrivals take the nearest free chair. */
  place(state: OfficeState, layout: Layout, positions?: ReadonlyMap<string, Vec2>): Map<string, Placement> {
    const out = new Map<string, Placement>()
    const meetings = liveMeetings(state)
    this.assignRooms(meetings, layout.rooms.length)
    // Each present agent goes to the live meeting (with a room) it joined most recently.
    const memberOf = new Map<string, { meeting: Meeting; joinedAt: number; order: number }>()
    for (const m of meetings) {
      if (!this.roomOf.has(m.meetingId)) continue
      const ids = activeAgentMembers(m)
      ids.forEach((id, order) => {
        const joinedAt = m.members.find((x) => x.kind === 'agent' && x.id === id)?.joinedAt ?? 0
        const prev = memberOf.get(id)
        if (!prev || joinedAt > prev.joinedAt) memberOf.set(id, { meeting: m, joinedAt, order })
      })
    }
    // Free chairs held by agents no longer in that room.
    for (const [agentId, seatId] of [...this.chairOf]) {
      const mo = memberOf.get(agentId)
      const room = mo ? this.roomOf.get(mo.meeting.meetingId) : undefined
      const seat = layout.seats.get(seatId)
      if (room === undefined || !seat || seat.room !== room) this.chairOf.delete(agentId)
    }
    const agents = [...state.agents.values()].sort((a, b) => (a.agentId < b.agentId ? -1 : 1))
    const taken = new Set(this.chairOf.values())
    const pending: { agent: AgentInfo; meeting: Meeting; order: number; room: number }[] = []
    for (const a of agents) {
      if (!isPresent(state, a)) {
        out.set(a.agentId, { spot: null, where: 'away', order: 0 })
        continue
      }
      const mo = memberOf.get(a.agentId)
      const room = mo ? this.roomOf.get(mo.meeting.meetingId) : undefined
      if (mo && room !== undefined) {
        pending.push({ agent: a, meeting: mo.meeting, order: mo.order, room })
        continue
      }
      out.set(a.agentId, this.desk(a, layout))
    }
    // Chairs in join order so the host gets the head of the table.
    pending.sort((p, q) => p.order - q.order || (p.agent.agentId < q.agent.agentId ? -1 : 1))
    for (const p of pending) {
      const roomSpec = layout.rooms[p.room]
      let seatId = this.chairOf.get(p.agent.agentId)
      if (!seatId && roomSpec) {
        // Chairs facing the camera first, then the far side, then standing spots; nearest free one wins.
        const groups = [roomSpec.chairs.slice(0, 3), roomSpec.chairs.slice(3), roomSpec.stands]
        const from = positions?.get(p.agent.agentId)
        for (const group of groups) {
          const free = group.filter((id) => !taken.has(id))
          if (!free.length) continue
          if (from) {
            let best = free[0] as string
            let bestD = Number.POSITIVE_INFINITY
            for (const id of free) {
              const s = layout.seats.get(id)
              if (!s) continue
              const d = Math.hypot(s.approach[0] - from[0], s.approach[1] - from[1])
              if (d < bestD) {
                bestD = d
                best = id
              }
            }
            seatId = best
          } else seatId = free[0]
          break
        }
        if (seatId) {
          this.chairOf.set(p.agent.agentId, seatId)
          taken.add(seatId)
        }
      }
      const seat = seatId ? layout.seats.get(seatId) : undefined
      if (!seat) {
        // Room is full: attend from the desk.
        out.set(p.agent.agentId, this.desk(p.agent, layout))
        continue
      }
      out.set(p.agent.agentId, {
        spot: toSpot(seat),
        where: 'meeting',
        meetingId: p.meeting.meetingId,
        room: p.room,
        order: p.order,
      })
    }
    return out
  }

  private desk(a: AgentInfo, layout: Layout): Placement {
    const seat = layout.seats.get(deskSeatId(a.deviceId, a.seat))
    return seat ? { spot: toSpot(seat), where: 'desk', order: 0 } : { spot: null, where: 'away', order: 0 }
  }

  reset(): void {
    this.roomOf.clear()
    this.chairOf.clear()
  }
}
