// The live office model behind the renderer. It listens to store events (each stamped with the scene time it
// was applied at), keeps the floor plan in sync with the machines, moves characters through the director's
// placements and records the short-lived effects: speech bubbles, envelopes, chip changes, approval cards.
// frameAt(t) evaluates everything at a moment. Pure (no DOM), so tests can drive it with fixture frames.

import type { AgentInfo, Approval, HubToUiFrame, UiMessage } from '../../../src/shared/protocol'
import type { OfficeState } from '../state/reducer'
import { activeAgentMembers, isDozing, isPresent, liveMeetings, pendingApprovalFor } from '../state/selectors'
import type { FrameEvent } from '../state/store'
import { type Look, lookFor } from './appearance'
import { Director, type Placement, STAGGER } from './director'
import type {
  Act,
  Bubble,
  CardState,
  CharFrame,
  Chip,
  EnvelopeFrame,
  Frame,
  HuddleFrame,
  MonitorState,
  RoomFrame,
} from './frame'
import { buildLayout, type Layout, layoutMachines, type Room, roomCount, seatOwnerKey } from './layout'
import { clamp, smooth, type Vec2 } from './math'
import { Motion, type MotionCtx, type Spot } from './motion'
import { buildNav, type Nav, pathAt } from './nav'

export const ENVELOPE_FLIGHT = 1.9
export const ENVELOPE_TAIL = 0.6
export const CARD_LINGER = 1.8
export const APPROVED_HAND = 0.8
export const WAKE_STRETCH = 0.9
/** People going through a meeting room's glass door pass at least this many seconds apart. */
export const DOOR_GAP = 0.75

const NEG = Number.NEGATIVE_INFINITY

interface CharRt {
  id: string
  motion: Motion
  placement: Placement | null
  look: Look
  agent: AgentInfo
  chip: Chip | null
  prevChip: Chip | null
  chipAt: number
  statusAt: number
  wakeAt: number
  approvedAt: number
  bubble: Bubble | null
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
  from: string | 'operator'
  to: string
  kind: 'ask' | 'answer' | 'chat'
  at: number
}

export function bubbleDuration(text: string): number {
  return clamp(2.3 + text.length * 0.045, 2.6, 6.5)
}

export class Scene {
  layout: Layout
  nav: Nav
  readonly director = new Director()
  private state: OfficeState | null = null
  private readonly chars = new Map<string, CharRt>()
  private envelopes: EnvelopeRt[] = []
  private readonly approvalSeen = new Map<string, number>()
  private readonly approvalSettled = new Map<string, number>()
  private readonly roomHist = new Map<number, RoomHist>()
  private readonly roomArt = new Map<string, { name: string; version: number; at: number }>()
  private readonly roomBubble = new Map<string, Bubble>()
  private roomLines = new Map<string, { who: string; text: string; color: string }[]>()
  private seatAgent = new Map<string, string>()
  /** Door passing times already promised per room door ('in:0', 'out:2'), so later walkers keep a gap. */
  private readonly doorSlots = new Map<string, number[]>()
  private maxRooms = 1
  private snapshots = 0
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

  /** Store listener. */
  onEvent(state: OfficeState, ev: FrameEvent | null, now: number): void {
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
        this.recomputeLines(state)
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
        } else if (!this.approvalSettled.has(a.approvalId)) {
          this.approvalSettled.set(a.approvalId, at)
          if (a.status === 'allowed') {
            const rt = this.chars.get(a.agentId)
            if (rt) rt.approvedAt = at
          }
        }
        return
      }
      case 'message':
        this.onMessage(f.message, at)
        this.recomputeLines(state)
        return
      case 'artifact.update':
        if (f.artifact.roomId)
          this.roomArt.set(f.artifact.roomId, { name: f.artifact.name, version: f.artifact.version, at })
        return
      default:
        return
    }
  }

  private noteStatus(rt: CharRt, before: AgentInfo, after: AgentInfo, at: number): void {
    const s0 = before.status
    const s1 = after.status
    if (s0.since !== s1.since || s0.state !== s1.state) rt.statusAt = at
    const chip0 = rt.chip
    const chip1: Chip | null =
      s1.state === 'working' && s1.activity && s1.activity.kind !== 'think'
        ? { kind: s1.activity.kind, label: s1.activity.label }
        : null
    if ((chip0?.kind ?? '') !== (chip1?.kind ?? '') || (chip0?.label ?? '') !== (chip1?.label ?? '')) {
      rt.prevChip = chip0
      rt.chip = chip1
      rt.chipAt = at
    }
    const wasDozing = isDozing(before, this.wallOf(at) - 1)
    if (wasDozing && s1.state !== 'idle' && s1.state !== 'offline') rt.wakeAt = at
    rt.agent = after
  }

  private onMessage(m: UiMessage, at: number): void {
    const from = m.from
    if (m.to.kind === 'room') {
      const roomId = m.to.roomId
      if (from.kind === 'agent') {
        const rt = this.chars.get(from.agentId)
        if (!rt) return
        const cur = rt.bubble
        if (m.type === 'artifact' && m.artifact && cur && at < cur.t1) {
          cur.artifact = { name: m.artifact.name, version: m.artifact.version }
          cur.artT = at
          cur.t1 = Math.max(cur.t1, at + 3.2)
          return
        }
        const kind =
          m.type === 'artifact'
            ? 'artifact'
            : m.type === 'ask'
              ? 'ask'
              : m.type === 'answer'
                ? 'answer'
                : 'chat'
        const bubble: Bubble = { key: m.id, text: m.text, t0: at, t1: at + bubbleDuration(m.text), kind }
        if (m.artifact) {
          bubble.artifact = { name: m.artifact.name, version: m.artifact.version }
          bubble.artT = at
        }
        rt.bubble = bubble
      } else {
        this.roomBubble.set(roomId, {
          key: m.id,
          text: m.text,
          t0: at,
          t1: at + bubbleDuration(m.text),
          kind: from.kind === 'operator' ? 'operator' : 'system',
        })
      }
      return
    }
    // Direct message: an envelope flies from the sender to the recipient.
    if (from.kind === 'system') return
    const kind = m.type === 'ask' ? 'ask' : m.type === 'answer' ? 'answer' : 'chat'
    this.envelopes.push({
      key: m.id,
      from: from.kind === 'agent' ? from.agentId : 'operator',
      to: m.to.agentId,
      kind,
      at,
    })
    this.envelopes = this.envelopes.filter((e) => at - e.at < ENVELOPE_FLIGHT + ENVELOPE_TAIL + 1)
  }

  private recomputeLines(state: OfficeState): void {
    const live = new Set(liveMeetings(state).map((m) => m.meetingId))
    const lines = new Map<string, { who: string; text: string; color: string }[]>()
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i] as UiMessage
      if (m.to.kind !== 'room' || !live.has(m.to.roomId)) continue
      const list = lines.get(m.to.roomId) ?? []
      if (list.length >= 3) continue
      const who =
        m.from.kind === 'agent' ? (state.agents.get(m.from.agentId)?.name ?? m.fromLabel) : m.fromLabel
      const color =
        m.from.kind === 'agent' ? (this.chars.get(m.from.agentId)?.look.color ?? '#9fd6ff') : '#f2c063'
      list.unshift({ who, text: m.text, color })
      lines.set(m.to.roomId, list)
    }
    this.roomLines = lines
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
          chip: null,
          prevChip: null,
          chipAt: NEG,
          statusAt: at,
          wakeAt: NEG,
          approvedAt: NEG,
          bubble: null,
        }
        const act = agent.status.activity
        if (agent.status.state === 'working' && act && act.kind !== 'think')
          rt.chip = { kind: act.kind, label: act.label }
        this.chars.set(id, rt)
        if (teleport) continue
      }
      rt.agent = agent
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
    const wall = this.wallOf(t)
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
      t,
      wall,
      chars,
      byId,
      monitors,
      rooms: this.roomFrames(t, byId),
      huddles: this.huddleFrames(byId),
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
    const ownDesk = `desk:${agent.deviceId}:${agent.seat}`
    const atDesk = pose.seated?.id === ownDesk
    const spotId = pose.spot ?? ''
    const inMeeting = spotId.startsWith('room:') || spotId.startsWith('stand:')
    const st = agent.status
    const card = s ? this.cardFor(rt, agent, t, s) : null
    const bubble = rt.bubble && t >= rt.bubble.t0 && t < rt.bubble.t1 + 0.3 ? rt.bubble : null
    let act: Act = 'idle'
    let actU = 0
    const moving = pose.walking || pose.hop
    if (pose.walking) act = 'walk'
    else if (pose.hop) act = 'hop'
    else if (card && (card.status === 'pending' || card.status === 'waiting')) {
      act = 'raise'
      actU = t - card.t0
    } else if (t - rt.approvedAt < APPROVED_HAND) {
      act = 'approved'
      actU = t - rt.approvedAt
    } else if (inMeeting) act = bubble && t < bubble.t1 ? 'talk' : 'listen'
    else if (atDesk) {
      if (t - rt.wakeAt < WAKE_STRETCH) {
        act = 'wake'
        actU = t - rt.wakeAt
      } else if (st.state === 'working') {
        const k = st.activity?.kind
        act = k === 'think' ? 'think' : k === 'read' || k === 'search' || k === 'web' ? 'read' : 'type'
      } else if (st.state === 'idle' && isDozing(agent, wall)) act = 'sleep'
      else act = 'idle'
    } else if (!pose.seated) act = 'stand'
    if (bubble && !moving && act === 'listen') act = 'talk'
    let ring: CharFrame['ring'] = null
    if (card && (card.status === 'pending' || card.status === 'waiting'))
      ring = { kind: card.quiet ? 'wait' : 'pending', u: t - card.t0 }
    else if (card?.settledAt != null && t - card.settledAt < 1.4 && card.status !== 'cancelled')
      ring = { kind: card.status === 'allowed' ? 'ok' : 'deny', u: t - card.settledAt }
    const chipVisible = rt.chip && atDesk && !moving && !card
    return {
      id: rt.id,
      agent,
      look: rt.look,
      pose,
      act,
      actU,
      atDesk,
      inMeeting,
      bubble,
      thinking: !moving && st.state === 'working' && st.activity?.kind === 'think' && !card,
      chip: chipVisible && rt.chip ? { cur: rt.chip, prev: rt.prevChip, u: t - rt.chipAt } : null,
      card,
      ring,
      sleepy: act === 'sleep',
      note: st.note?.trim() ? st.note.trim() : null,
      selected: this.selected === rt.id,
      hovered: this.hovered === rt.id,
      inDoorway: pose.x < 0.34,
      glance: 0,
      deskOwner: seatOwnerKey(agent.deviceId, agent.seat),
      rig: null,
    }
  }

  private cardFor(rt: CharRt, agent: AgentInfo, t: number, s: OfficeState): CardState | null {
    const pending = pendingApprovalFor(s, agent.agentId)
    if (pending) return this.cardOf(pending, 'pending', this.approvalSeen.get(pending.approvalId) ?? t, null)
    // A decision lingers in green or red for a moment.
    let best: Approval | null = null
    let bestAt = NEG
    for (const [id, at] of this.approvalSettled) {
      if (t - at >= CARD_LINGER || t < at) continue
      const a = s.approvals.get(id)
      if (!a || a.agentId !== agent.agentId) continue
      if (at > bestAt) {
        best = a
        bestAt = at
      }
    }
    if (best && best.status !== 'pending')
      return this.cardOf(best, best.status, this.approvalSeen.get(best.approvalId) ?? bestAt, bestAt)
    if (agent.status.state === 'waiting') {
      const label = agent.status.activity?.label ?? agent.status.note ?? 'Waiting for input'
      return {
        key: `wait:${agent.agentId}:${agent.status.since}`,
        status: 'waiting',
        approval: null,
        command: label,
        detail: label,
        tool: agent.status.activity?.kind ?? '',
        summary: 'Waiting for an answer in its terminal',
        blocking: false,
        quiet: true,
        t0: rt.statusAt,
        settledAt: null,
      }
    }
    return null
  }

  private cardOf(a: Approval, status: CardState['status'], t0: number, settledAt: number | null): CardState {
    // The whole detail travels to the card (newlines kept, outer blank lines dropped): an operator must be
    // able to read every line of a command before allowing it.
    const detail = (a.detail || a.summary).replace(/^\s*\n/, '').trimEnd()
    const command = detail.split('\n').find((l) => l.trim()) ?? a.summary
    return {
      key: a.approvalId,
      status,
      approval: a,
      command: command.trim(),
      detail,
      tool: a.tool,
      summary: a.summary,
      blocking: a.kind === 'blocking',
      quiet: a.kind !== 'blocking',
      t0,
      settledAt,
    }
  }

  /** Live meetings that got no room: the members stay at their desks and a badge links them. */
  private huddleFrames(byId: Map<string, CharFrame>): HuddleFrame[] {
    const s = this.state
    if (!s) return []
    const out: HuddleFrame[] = []
    for (const m of liveMeetings(s)) {
      if (this.director.roomOf.has(m.meetingId)) continue
      const members = activeAgentMembers(m).filter((id) => byId.has(id))
      if (!members.length) continue
      out.push({ meetingId: m.meetingId, topic: m.topic, status: m.status, members })
    }
    return out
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
        const on = hist.onAt === NEG ? 1 : smooth((t - hist.onAt) / 0.6)
        const off = 1 - smooth((t - hist.offAt) / 0.9)
        power = Math.max(0, Math.min(on, off))
        badge = Math.max(0, Math.min(on, 1 - smooth((t - hist.offAt - 1.8) / 0.6)))
      }
      let members = 0
      for (const cf of byId.values()) {
        const sp = cf.pose.spot ?? ''
        if (sp.startsWith(`room:${room.index}:`) || sp.startsWith(`stand:${room.index}:`)) members++
      }
      const art = hist ? this.roomArt.get(hist.meetingId) : undefined
      const rb = hist ? this.roomBubble.get(hist.meetingId) : undefined
      out.push({
        index: room.index,
        meeting,
        power,
        badge,
        members,
        artU: art && t >= art.at ? t - art.at : -1,
        artifact: art ? { name: art.name, version: art.version } : null,
        bubble: rb && t >= rb.t0 && t < rb.t1 + 0.3 ? rb : null,
        lines: hist ? (this.roomLines.get(hist.meetingId) ?? []) : [],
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
  colorOf(agentId: string): string | null {
    return this.chars.get(agentId)?.look.color ?? null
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
