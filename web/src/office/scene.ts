// The live office model behind the renderer. It listens to store events (each stamped with the scene time it
// was applied at), keeps the floor plan in sync with the machines, moves characters through the director's
// placements and records what happens for a moment: something was said, a message flies, a decision was made.
// frameAt(t) evaluates everything at a moment. Pure (no DOM), so tests can drive it with fixture frames.

import { type AgentInfo, type HubToUiFrame, TEAM_ROOM_ID, type UiMessage } from '../../../src/shared/protocol'
import type { OfficeState } from '../state/reducer'
import { activeAgentMembers, isDozing, isPresent, liveMeetings, pendingApprovalFor } from '../state/selectors'
import type { FrameEvent } from '../state/store'
import { type Look, lookFor, strangerLook } from './appearance'
import { Director, type Placement, STAGGER } from './director'
import type { Act, CharFrame, EnvelopeFrame, Frame, MonitorState, RoomFrame, Speech } from './frame'
import { buildLayout, type Layout, layoutMachines, type Room, roomCount, seatOwnerKey } from './layout'
import { clamp, smooth, type Vec2 } from './math'
import { Motion, type MotionCtx, type Spot } from './motion'
import { buildNav, type Nav, pathAt } from './nav'

export const ENVELOPE_FLIGHT = 1.9
export const ENVELOPE_TAIL = 0.6
/** Seconds a mark for something said stays up. */
export const SPEECH_S = 2.6
/** Seconds the ring stays green or red after a decision. */
const DECIDED_S = 1.4
/** A message to the whole office leaves one after the other, this many seconds apart. */
const FAN_OUT_S = 0.09
export const APPROVED_HAND = 0.8
export const WAKE_STRETCH = 0.9
/** People going through a meeting room's glass door pass at least this many seconds apart. */
export const DOOR_GAP = 0.75

/**
 * The moment at which a still office stands, in seconds: whatever comes and goes has settled, and nobody is
 * in the middle of a blink.
 */
export const STILL_S = 5.3

const NEG = Number.NEGATIVE_INFINITY

export const minuteOf = (wall: number): number => Math.floor(wall / 60_000) * 60_000

interface CharRt {
  id: string
  motion: Motion
  placement: Placement | null
  look: Look
  agent: AgentInfo
  statusAt: number
  wakeAt: number
  /** The last decision about something this agent wanted to do. */
  decided: { ok: boolean; at: number } | null
  speech: Speech | null
}

interface RoomHist {
  meetingId: string
  onAt: number
  offAt: number
}

interface Move {
  rt: CharRt
  pl: Placement
  prev: Placement | null
  delay: number
}

/**
 * When a planned walk passes a meeting room's glass door (entering or leaving), in scene seconds, or null
 * when it does not. The plan is previewed on a copy, so the character is untouched.
 */
export function doorCrossing(
  motion: Motion,
  spot: Spot | null,
  at: number,
  ctx: MotionCtx,
  delay: number,
  room: Room,
  entering: boolean,
): number | null {
  const m = motion.clone()
  m.goTo(spot, at, ctx, delay)
  let walk: Extract<Motion['plan'][number], { type: 'walk' }> | null = null
  for (const sg of m.plan) if (sg.type === 'walk' && sg.t0 >= at - 1e-9) walk = sg
  if (!walk) return null
  const inside = (p: Vec2) => p[1] < room.y1 - 0.05 && p[0] > room.x0 && p[0] < room.x1
  let d = -1
  for (let x = 0; x <= walk.path.len; x += 0.05) {
    if (inside(pathAt(walk.path, x)) === entering) {
      d = x
      break
    }
  }
  if (d < 0) return null
  let lo = 0
  let hi = walk.prof.T
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2
    if (walk.prof.dist(mid) < d) lo = mid
    else hi = mid
  }
  return walk.t0 + hi
}

interface EnvelopeRt {
  key: string
  from: string
  to: string
  kind: Speech['kind']
  at: number
}

const kindOf = (m: UiMessage): Speech['kind'] => (m.type === 'ask' || m.type === 'answer' ? m.type : 'chat')

export class Scene {
  layout: Layout
  nav: Nav
  readonly director = new Director()
  private state: OfficeState | null = null
  private readonly chars = new Map<string, CharRt>()
  private envelopes: EnvelopeRt[] = []
  private readonly approvalSeen = new Map<string, number>()
  private readonly roomHist = new Map<number, RoomHist>()
  /** Meeting id -> when a file was last shared there. */
  private readonly roomArt = new Map<string, number>()
  private seatAgent = new Map<string, string>()
  /** Door passing times already promised per room door ('in:0', 'out:2'), so later walkers keep a gap. */
  private readonly doorSlots = new Map<string, number[]>()
  private maxRooms = 1
  private snapshots = 0
  private still = false
  /** Counts what happened, so that a still office is drawn again only then. */
  rev = 0
  /** Selected and hovered agents (renderer UI state). */
  selected: string | null = null
  hovered: string | null = null
  /** Called when the floor plan changes (renderer refits the camera and rebuilds caches). */
  onLayout: ((layout: Layout) => void) | null = null

  constructor(private readonly wallOf: (t: number) => number) {
    this.layout = buildLayout({ machines: [], rooms: 1 })
    this.nav = buildNav(this.layout)
  }

  get ready(): boolean {
    return this.state?.ready ?? false
  }

  get isStill(): boolean {
    return this.still
  }

  /** For people who asked for less motion: everybody is in place at once, and nothing walks, flies or bobs. */
  setStill(still: boolean, now: number): void {
    if (still === this.still) return
    this.still = still
    this.rev++
    this.envelopes = []
    for (const rt of this.chars.values()) {
      rt.speech = null
      if (still) rt.motion.place(rt.motion.target, now)
    }
  }

  /** Seconds since `at`; in a still office always long enough for everything to be over. */
  private since(at: number, t: number): number {
    return this.still ? STILL_S : t - at
  }

  /** Store listener. */
  onEvent(state: OfficeState, ev: FrameEvent | null, now: number): void {
    this.rev++
    const prev = this.state
    this.state = state
    const at = ev?.at ?? now
    if (ev) this.handleFrame(prev, state, ev.frame, at)
    if (!state.ready) return
    this.relayout(at, ev?.frame.t === 'snapshot')
    this.sync(at, ev?.frame.t === 'snapshot' && this.snapshots === 1)
  }

  private handleFrame(prev: OfficeState | null, state: OfficeState, f: HubToUiFrame, at: number): void {
    switch (f.t) {
      case 'snapshot':
        this.snapshots++
        if (this.snapshots === 1) {
          for (const a of f.approvals) {
            if (a.status === 'pending') this.approvalSeen.set(a.approvalId, at)
          }
        }
        for (const a of f.agents) {
          const rt = this.chars.get(a.agentId)
          if (rt) this.noteStatus(rt, rt.agent, a, at)
        }
        return
      case 'agent.update':
      case 'agent.status': {
        const id = f.t === 'agent.update' ? f.agent.agentId : f.agentId
        const rt = this.chars.get(id)
        const before = prev?.agents.get(id)
        const after = state.agents.get(id)
        if (rt && before && after) this.noteStatus(rt, before, after, at)
        return
      }
      case 'approval.update': {
        const a = f.approval
        if (a.status === 'pending') {
          if (!this.approvalSeen.has(a.approvalId)) this.approvalSeen.set(a.approvalId, at)
          return
        }
        this.approvalSeen.delete(a.approvalId)
        const rt = this.chars.get(a.agentId)
        const before = prev?.approvals.get(a.approvalId)?.status
        if (rt && before === 'pending' && (a.status === 'allowed' || a.status === 'denied'))
          rt.decided = { ok: a.status === 'allowed', at }
        return
      }
      case 'message':
        this.onMessage(f.message, at)
        return
      case 'artifact.update':
        if (f.artifact.roomId) this.roomArt.set(f.artifact.roomId, at)
        return
      default:
        return
    }
  }

  private noteStatus(rt: CharRt, before: AgentInfo, after: AgentInfo, at: number): void {
    const s0 = before.status
    const s1 = after.status
    if (s0.since !== s1.since || s0.state !== s1.state) rt.statusAt = at
    const wasDozing = isDozing(before, this.wallOf(at) - 1)
    if (wasDozing && s1.state !== 'idle' && s1.state !== 'offline') rt.wakeAt = at
    rt.agent = after
  }

  private onMessage(m: UiMessage, at: number): void {
    const { from, to } = m
    if (from.kind === 'system' || this.still) return
    if (to.kind === 'agent') {
      this.fly(m, from.kind === 'agent' ? from.agentId : 'operator', to.agentId, at)
      return
    }
    if (to.roomId === TEAM_ROOM_ID) {
      if (from.kind === 'agent') this.fly(m, from.agentId, 'operator', at)
      else
        for (const [i, r] of (m.recipients ?? []).entries())
          this.fly(m, 'operator', r.agentId, at + i * FAN_OUT_S)
      return
    }
    // In a meeting people talk to the room.
    const rt = from.kind === 'agent' ? this.chars.get(from.agentId) : undefined
    if (rt) rt.speech = { kind: kindOf(m), t0: at, t1: at + SPEECH_S }
  }

  private fly(m: UiMessage, from: string, to: string, at: number): void {
    this.envelopes = this.envelopes.filter((e) => at - e.at < ENVELOPE_FLIGHT + ENVELOPE_TAIL + 1)
    this.envelopes.push({ key: `${m.id}:${to}`, from, to, kind: kindOf(m), at })
  }

  // ---------- layout + placements ----------

  private relayout(at: number, snapshot: boolean): void {
    const s = this.state
    if (!s) return
    const machines = layoutMachines(s.machines.values(), s.agents.values())
    let present = 0
    for (const a of s.agents.values()) if (isPresent(s, a)) present++
    const want = roomCount(liveMeetings(s).length, present)
    // Rooms appear when needed and stay for the session, so the floor does not shrink under people.
    this.maxRooms = snapshot && this.snapshots <= 1 ? want : Math.max(this.maxRooms, want)
    const input = { machines, rooms: this.maxRooms }
    const next = buildLayout(input)
    this.seatAgent = new Map()
    for (const a of s.agents.values()) this.seatAgent.set(seatOwnerKey(a.deviceId, a.seat), a.agentId)
    if (next.key === this.layout.key) {
      this.refreshLooks()
      return
    }
    const old = this.layout
    this.layout = next
    this.nav = buildNav(next)
    this.refreshLooks()
    // Characters whose seat moved get up where they are and walk to the new one (sync plans the walk);
    // everybody else keeps going.
    for (const rt of this.chars.values()) {
      const target = rt.motion.target
      if (!target) continue
      const before = old.seats.get(target.id)
      const after = next.seats.get(target.id)
      if (after && before && before.x === after.x && before.y === after.y) continue
      const pose = rt.motion.poseAt(at)
      rt.motion = pose.visible
        ? Motion.at(
            {
              id: `moved:${rt.id}`,
              x: pose.x,
              y: pose.y,
              facing: pose.facing,
              approach: [pose.x, pose.y],
              sit: false,
            },
            at,
          )
        : Motion.at(null, at)
      rt.placement = null
    }
    this.onLayout?.(next)
  }

  private refreshLooks(): void {
    const podIndex = new Map(this.layout.pods.map((p) => [p.deviceId, p.index]))
    for (const rt of this.chars.values())
      rt.look = lookFor(podIndex.get(rt.agent.deviceId) ?? 0, rt.agent.seat)
  }

  private sync(at: number, teleport: boolean): void {
    const s = this.state
    if (!s) return
    const positions = new Map<string, [number, number]>()
    for (const rt of this.chars.values()) {
      const p = rt.motion.poseAt(at)
      positions.set(rt.id, p.visible ? [p.x, p.y] : [this.layout.door.inside[0], this.layout.door.inside[1]])
    }
    const placements = this.director.place(s, this.layout, positions)
    const podIndex = new Map(this.layout.pods.map((p) => [p.deviceId, p.index]))
    const ctx = { nav: this.nav, door: this.layout.door }
    const moves: Move[] = []
    for (const [id, pl] of placements) {
      const agent = s.agents.get(id)
      if (!agent) continue
      let rt = this.chars.get(id)
      if (!rt) {
        rt = {
          id,
          motion: Motion.at(teleport ? pl.spot : null, at),
          placement: teleport ? pl : null,
          look: lookFor(podIndex.get(agent.deviceId) ?? 0, agent.seat),
          agent,
          statusAt: at,
          wakeAt: NEG,
          decided: null,
          speech: null,
        }
        this.chars.set(id, rt)
        if (teleport) continue
      }
      rt.agent = agent
      if (this.still) {
        rt.motion.place(pl.spot, at)
        rt.placement = pl
        continue
      }
      const prevPl = rt.placement
      if ((pl.spot?.id ?? null) === (rt.motion.target?.id ?? null)) {
        rt.placement = pl
        continue
      }
      // Stagger groups: meeting arrivals in join order, departures in the order they sat.
      let delay = 0
      if (pl.where === 'meeting') delay = pl.order * STAGGER
      else if (prevPl?.where === 'meeting') delay = prevPl.order * STAGGER
      moves.push({ rt, pl, prev: prevPl, delay })
    }
    this.scheduleDoors(moves, at, ctx)
    for (const m of moves) {
      m.rt.motion.goTo(m.pl.spot, at, ctx, m.delay)
      m.rt.placement = m.pl
    }
    // Rooms: remember when each one's meeting started and ended so screens and lights fade.
    const roomMeeting = new Map<number, string>()
    for (const [meetingId, room] of this.director.roomOf) roomMeeting.set(room, meetingId)
    for (let r = 0; r < this.layout.rooms.length; r++) {
      const cur = roomMeeting.get(r)
      const hist = this.roomHist.get(r)
      if (cur && (!hist || hist.meetingId !== cur))
        this.roomHist.set(r, { meetingId: cur, onAt: teleport ? NEG : at, offAt: Number.POSITIVE_INFINITY })
      else if (!cur && hist && hist.offAt === Number.POSITIVE_INFINITY) hist.offAt = at
    }
  }

  /**
   * Groups walking into (or out of) the same meeting room would bunch up in its glass doorway. Departures
   * are delayed so that everyone passes the door at least DOOR_GAP apart, counting walkers scheduled
   * earlier, in the order they would naturally reach it.
   */
  private scheduleDoors(moves: Move[], at: number, ctx: MotionCtx): void {
    const groups = new Map<string, { m: Move; cross: number; room: Room; entering: boolean }[]>()
    for (const m of moves) {
      const entering = m.pl.where === 'meeting' && m.pl.room !== undefined
      const leaving = !entering && m.prev?.where === 'meeting' && m.prev.room !== undefined
      if (!entering && !leaving) continue
      const index = entering ? m.pl.room : m.prev?.room
      const room = index === undefined ? undefined : this.layout.rooms[index]
      if (!room) continue
      const cross = doorCrossing(m.rt.motion, m.pl.spot, at, ctx, m.delay, room, entering)
      if (cross === null) continue
      const key = `${entering ? 'in' : 'out'}:${room.index}`
      const list = groups.get(key) ?? []
      list.push({ m, cross, room, entering })
      groups.set(key, list)
    }
    for (const [key, list] of groups) {
      const slots = (this.doorSlots.get(key) ?? []).filter((x) => x > at - DOOR_GAP)
      list.sort((a, b) => a.cross - b.cross || (a.m.rt.id < b.m.rt.id ? -1 : 1))
      for (const e of list) {
        let cross = e.cross
        for (let guard = 0; guard < 64; guard++) {
          const clash = slots.find((x) => Math.abs(x - cross) < DOOR_GAP - 1e-6)
          if (clash === undefined) break
          cross = clash + DOOR_GAP
        }
        e.m.delay += cross - e.cross
        slots.push(cross)
      }
      this.doorSlots.set(key, slots)
    }
  }

  // ---------- evaluation ----------

  frameAt(t: number): Frame {
    const s = this.state
    // The hands of a still clock move once a minute.
    const wall = this.still ? minuteOf(this.wallOf(t)) : this.wallOf(t)
    const chars: CharFrame[] = []
    const byId = new Map<string, CharFrame>()
    let door = 0
    const inside = this.layout.door.inside
    for (const rt of this.chars.values()) {
      const pose = rt.motion.poseAt(t)
      door = Math.max(door, rt.motion.doorAt(t))
      // The door stays open while anyone is near it, including the frames where a walker is still fully
      // transparent at the threshold (the very start of an entry and the end of an exit).
      if (pose.visible || pose.walking) {
        const d = Math.hypot(pose.x - inside[0], pose.y - inside[1])
        if (pose.x < 2.2) door = Math.max(door, smooth((1.9 - d) / 0.8))
      }
      if (!pose.visible) continue
      const agent = s?.agents.get(rt.id) ?? rt.agent
      const cf = this.charFrame(rt, agent, pose, t, wall, s)
      chars.push(cf)
      byId.set(cf.id, cf)
    }
    // In a meeting, listeners glance at whoever is talking and the speaker looks around the table.
    for (const c of chars) {
      if (!c.inMeeting) continue
      const room = (c.pose.spot ?? '').split(':')[1]
      const talker = chars.find(
        (o) => o !== c && o.act === 'talk' && (o.pose.spot ?? '').split(':')[1] === room,
      )
      const sx = (p: CharFrame) => p.pose.x - p.pose.y
      if (talker) c.glance = Math.max(-1, Math.min(1, (sx(talker) - sx(c)) / 2.5))
      else if (c.act === 'talk') c.glance = Math.sin(t * 0.7 + c.look.idx) * 0.8
    }
    const monitors = new Map<string, { state: MonitorState; color: string; idx: number }>()
    for (const f of this.layout.furniture) {
      if (f.kind !== 'monitor') continue
      const agentId = this.seatAgent.get(f.owner)
      const rt = agentId ? this.chars.get(agentId) : undefined
      const cf = agentId ? byId.get(agentId) : undefined
      let state: MonitorState = 'off'
      if (rt && s) {
        const agent = s.agents.get(rt.id)
        if (agent && isPresent(s, agent)) state = 'away'
        if (cf?.atDesk) {
          state =
            cf.act === 'type'
              ? 'work'
              : cf.act === 'sleep'
                ? 'sleep'
                : cf.act === 'raise'
                  ? 'alert'
                  : cf.act === 'approved'
                    ? 'ok'
                    : 'on'
        }
      }
      monitors.set(f.owner, { state, color: rt?.look.color ?? '#9fe0ff', idx: rt?.look.idx ?? 0 })
    }
    return {
      t: this.still ? STILL_S : t,
      wall,
      chars,
      byId,
      monitors,
      rooms: this.roomFrames(t, byId),
      envelopes: this.envelopeFrames(t),
      door,
      paused: s?.policy?.paused ?? false,
    }
  }

  private charFrame(
    rt: CharRt,
    agent: AgentInfo,
    pose: CharFrame['pose'],
    t: number,
    wall: number,
    s: OfficeState | null,
  ): CharFrame {
    const atDesk = pose.seated?.id === `desk:${agent.deviceId}:${agent.seat}`
    const spotId = pose.spot ?? ''
    const inMeeting = spotId.startsWith('room:') || spotId.startsWith('stand:')
    const st = agent.status
    const need = s ? this.needOf(rt, agent, t, s) : null
    const speech = rt.speech && t >= rt.speech.t0 && t < rt.speech.t1 + 0.3 ? rt.speech : null
    const moving = pose.walking || pose.hop
    const sinceDecision = rt.decided ? this.since(rt.decided.at, t) : Number.POSITIVE_INFINITY
    let act: Act = 'idle'
    let actU = 0
    if (pose.walking) act = 'walk'
    else if (pose.hop) act = 'hop'
    else if (need) {
      act = 'raise'
      actU = this.since(need.at, t)
    } else if (rt.decided?.ok && sinceDecision < APPROVED_HAND) {
      act = 'approved'
      actU = sinceDecision
    } else if (inMeeting) act = speech && t < speech.t1 ? 'talk' : 'listen'
    else if (atDesk) {
      if (this.since(rt.wakeAt, t) < WAKE_STRETCH) {
        act = 'wake'
        actU = this.since(rt.wakeAt, t)
      } else if (st.state === 'working') {
        const k = st.activity?.kind
        act = k === 'think' ? 'think' : k === 'read' || k === 'search' || k === 'web' ? 'read' : 'type'
      } else if (st.state === 'idle' && isDozing(agent, wall)) act = 'sleep'
    } else if (!pose.seated) act = 'stand'
    let ring: CharFrame['ring'] = null
    if (need) ring = { kind: need.kind === 'approval' ? 'pending' : 'wait', u: this.since(need.at, t) }
    else if (rt.decided && sinceDecision < DECIDED_S)
      ring = { kind: rt.decided.ok ? 'ok' : 'deny', u: sinceDecision }
    return {
      id: rt.id,
      agent,
      look: rt.look,
      pose,
      act,
      actU,
      atDesk,
      inMeeting,
      speech,
      thinking: !moving && st.state === 'working' && st.activity?.kind === 'think' && !need,
      needs: need?.kind ?? null,
      ring,
      sleepy: act === 'sleep',
      selected: this.selected === rt.id,
      hovered: this.hovered === rt.id,
      inDoorway: pose.x < 0.34,
      glance: 0,
      deskOwner: seatOwnerKey(agent.deviceId, agent.seat),
      rig: null,
    }
  }

  private needOf(
    rt: CharRt,
    agent: AgentInfo,
    t: number,
    s: OfficeState,
  ): { kind: 'approval' | 'input'; at: number } | null {
    const pending = pendingApprovalFor(s, agent.agentId)
    if (pending)
      return {
        kind: pending.kind === 'blocking' ? 'approval' : 'input',
        at: this.approvalSeen.get(pending.approvalId) ?? t,
      }
    return agent.status.state === 'waiting' ? { kind: 'input', at: rt.statusAt } : null
  }

  private roomFrames(t: number, byId: Map<string, CharFrame>): RoomFrame[] {
    const s = this.state
    const out: RoomFrame[] = []
    for (const room of this.layout.rooms) {
      const hist = this.roomHist.get(room.index)
      const meeting = hist && s ? (s.meetings.get(hist.meetingId) ?? null) : null
      let power = 0
      let badge = 0
      if (hist) {
        const over = hist.offAt === Number.POSITIVE_INFINITY ? NEG : this.since(hist.offAt, t)
        const on = hist.onAt === NEG ? 1 : smooth(this.since(hist.onAt, t) / 0.6)
        power = Math.max(0, Math.min(on, 1 - smooth(over / 0.9)))
        badge = Math.max(0, Math.min(on, 1 - smooth((over - 1.8) / 0.6)))
      }
      let members = 0
      for (const cf of byId.values()) {
        const sp = cf.pose.spot ?? ''
        if (sp.startsWith(`room:${room.index}:`) || sp.startsWith(`stand:${room.index}:`)) members++
      }
      const art = hist ? this.roomArt.get(hist.meetingId) : undefined
      out.push({
        index: room.index,
        meeting,
        power,
        badge,
        members,
        artU: art !== undefined && t >= art ? this.since(art, t) : -1,
      })
    }
    return out
  }

  private envelopeFrames(t: number): EnvelopeFrame[] {
    const out: EnvelopeFrame[] = []
    for (const e of this.envelopes) {
      const dt = t - e.at
      if (dt < 0 || dt > ENVELOPE_FLIGHT + ENVELOPE_TAIL) continue
      out.push({
        key: e.key,
        from: e.from,
        to: e.to,
        kind: e.kind,
        u: clamp(dt / ENVELOPE_FLIGHT, 0, 1),
        after: dt > ENVELOPE_FLIGHT ? dt - ENVELOPE_FLIGHT : -1,
      })
    }
    return out
  }

  /** Room index and meeting for tests and the renderer's click handling. */
  meetingInRoom(index: number): string | null {
    for (const [id, r] of this.director.roomOf) if (r === index) return id
    return null
  }

  /** Characters currently known (tests). */
  characterIds(): string[] {
    return [...this.chars.keys()]
  }

  /** Body colour of an agent's character (panels reuse it for avatars). */
  /** The looks of an agent, also while it is not in the office. */
  lookOf(agent: AgentInfo): Look {
    const pod = this.layout.pods.find((p) => p.deviceId === agent.deviceId)
    return pod ? lookFor(pod.index, agent.seat) : strangerLook(agent.agentId)
  }

  motionOf(agentId: string): Motion | undefined {
    return this.chars.get(agentId)?.motion
  }

  /** Members of live meetings by room, for the hidden agent list and tests. */
  roomMembers(): Map<number, string[]> {
    const out = new Map<number, string[]>()
    const s = this.state
    if (!s) return out
    for (const m of liveMeetings(s)) {
      const r = this.director.roomOf.get(m.meetingId)
      if (r !== undefined) out.set(r, activeAgentMembers(m))
    }
    return out
  }
}
