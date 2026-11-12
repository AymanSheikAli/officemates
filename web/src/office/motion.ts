// Character motion as time-stamped segments: hidden -> walk in through the door -> sit down -> seated ->
// stand up -> walk -> sit ... -> walk out. A goal change at time `now` rewrites the plan from `now` on, so
// the pose is a pure function of time between events. That keeps live mode smooth and makes the fixture's
// ?t=SECONDS jumps exact: events are applied at their own timestamps, then the frame is evaluated.

import { SEAT_H } from './iso'
import { angLerp, clamp, easeInOut, lerp, smooth, type Vec2 } from './math'
import { findPath, makePath, type Nav, type Path, type Profile, pathAt, WALK_V, walkProfile } from './nav'

export const HOP = 0.6
/** Tiles per step: with WALK_V that is about 3.3 steps a second (WALK_V / STRIDE). */
export const STRIDE = 0.55
export const TURN = 0.35
/** Tiles over which a character fades in or out at the door. */
export const FADE_DIST = 0.7
/** The door slides open this long before someone steps through, and closes this long after. */
export const DOOR_LEAD = 0.6

/** Cruise speed for a trip. One calm pace for every distance: hurrying reads as scurrying at this scale. */
export function cruiseSpeed(_len: number): number {
  return WALK_V
}

export interface Spot {
  id: string
  x: number
  y: number
  facing: number
  approach: Vec2
  /** Chairs are sat on; standing spots are not. */
  sit: boolean
}

export interface DoorPts {
  inside: Vec2
  outside: Vec2
}

export type Seg =
  | { type: 'hidden'; t0: number; t1: number }
  | { type: 'seated'; t0: number; t1: number; spot: Spot }
  | { type: 'standing'; t0: number; t1: number; x: number; y: number; facing: number; spot: string | null }
  | {
      type: 'turn'
      t0: number
      t1: number
      x: number
      y: number
      from: number
      to: number
      spot: string | null
    }
  | { type: 'stand'; t0: number; t1: number; spot: Spot }
  /** face0: the facing the walk arrived with, so the turn onto the chair starts from it. */
  | { type: 'sit'; t0: number; t1: number; spot: Spot; face0?: number }
  | {
      type: 'walk'
      t0: number
      t1: number
      path: Path
      prof: Profile
      /** Alpha at the start (fading in from the door) and whether it fades out at the end. */
      a0: number
      fadeOut: boolean
      startFacing: number
      /** Gait phase carried over from a walk this one re-routed, so the feet do not skip. */
      g0?: number
    }

export interface Pose {
  x: number
  y: number
  z: number
  facing: number
  /** 0 standing .. 1 seated */
  sit: number
  walking: boolean
  /** Gait phase in radians, driven by distance so feet never slide. */
  gait: number
  /** 0..1 of cruise speed */
  speed: number
  hop: boolean
  /** 0..1 through a sit/stand hop */
  hopU: number
  alpha: number
  visible: boolean
  /** Spot the character is at (seated or standing), null while moving or hidden. */
  spot: string | null
  /** Set while seated (sit > 0.98). */
  seated: Spot | null
}

export interface MotionCtx {
  nav: Nav
  door: DoorPts
}

const INF = Number.POSITIVE_INFINITY

function walkPose(g: Extract<Seg, { type: 'walk' }>, t: number): Pose {
  const tau = clamp(t - g.t0, 0, g.prof.T)
  const d = g.prof.dist(tau)
  const p = pathAt(g.path, d)
  const a = pathAt(g.path, d - 0.12)
  const b = pathAt(g.path, d + 0.32)
  let facing = Math.atan2(b[1] - a[1], b[0] - a[0])
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-4) facing = g.startFacing
  if (tau < 0.25) facing = angLerp(g.startFacing, facing, smooth(tau / 0.25))
  let alpha = Math.min(1, g.a0 + d / FADE_DIST)
  if (g.fadeOut) alpha = Math.min(alpha, clamp((g.path.len - d) / FADE_DIST, 0, 1))
  return {
    x: p[0],
    y: p[1],
    z: 0,
    facing,
    sit: 0,
    walking: true,
    gait: (g.g0 ?? 0) + (d / STRIDE) * Math.PI,
    speed: clamp(g.prof.speed(tau) / WALK_V, 0, 1),
    hop: false,
    hopU: 0,
    alpha,
    visible: alpha > 0.001,
    spot: null,
    seated: null,
  }
}

function hopPose(g: Extract<Seg, { type: 'stand' | 'sit' }>, t: number): Pose {
  const s = g.spot
  const u = clamp((t - g.t0) / HOP, 0, 1)
  const up = g.type === 'stand'
  const k = easeInOut(u)
  const from: Vec2 = up ? [s.x, s.y] : s.approach
  const to: Vec2 = up ? s.approach : [s.x, s.y]
  const dirMove = Math.atan2(to[1] - from[1], to[0] - from[0])
  const sitAmt = up ? 1 - k : k
  const dist = Math.hypot(to[0] - from[0], to[1] - from[1])
  const arrive = g.type === 'sit' ? (g.face0 ?? dirMove) : dirMove
  const facing =
    dist < 1e-3
      ? up
        ? s.facing
        : angLerp(arrive, s.facing, smooth(u * 1.6 - 0.2))
      : up
        ? angLerp(s.facing, dirMove, smooth(u * 1.3))
        : angLerp(arrive, s.facing, smooth(u * 1.6 - 0.2))
  return {
    x: lerp(from[0], to[0], k),
    y: lerp(from[1], to[1], k),
    z: SEAT_H * sitAmt + Math.sin(Math.PI * u) * 0.24,
    facing,
    sit: sitAmt,
    walking: false,
    gait: 0,
    speed: 0,
    hop: true,
    hopU: u,
    alpha: 1,
    visible: true,
    spot: null,
    seated: null,
  }
}

export function poseOf(g: Seg, t: number): Pose {
  switch (g.type) {
    case 'hidden':
      return {
        x: 0,
        y: 0,
        z: 0,
        facing: 0,
        sit: 0,
        walking: false,
        gait: 0,
        speed: 0,
        hop: false,
        hopU: 0,
        alpha: 0,
        visible: false,
        spot: null,
        seated: null,
      }
    case 'seated':
      return {
        x: g.spot.x,
        y: g.spot.y,
        z: SEAT_H,
        facing: g.spot.facing,
        sit: 1,
        walking: false,
        gait: 0,
        speed: 0,
        hop: false,
        hopU: 0,
        alpha: 1,
        visible: true,
        spot: g.spot.id,
        seated: g.spot,
      }
    case 'standing':
      return {
        x: g.x,
        y: g.y,
        z: 0,
        facing: g.facing,
        sit: 0,
        walking: false,
        gait: 0,
        speed: 0,
        hop: false,
        hopU: 0,
        alpha: 1,
        visible: true,
        spot: g.spot,
        seated: null,
      }
    case 'turn': {
      const u = clamp((t - g.t0) / (g.t1 - g.t0 || 1), 0, 1)
      return {
        x: g.x,
        y: g.y,
        z: 0,
        facing: angLerp(g.from, g.to, smooth(u)),
        sit: 0,
        walking: false,
        gait: 0,
        speed: 0,
        hop: false,
        hopU: 0,
        alpha: 1,
        visible: true,
        spot: null,
        seated: null,
      }
    }
    case 'stand':
    case 'sit':
      return hopPose(g, t)
    case 'walk':
      return walkPose(g, t)
  }
}

export class Motion {
  private segs: Seg[]
  private goal: Spot | null

  private constructor(segs: Seg[], goal: Spot | null) {
    this.segs = segs
    this.goal = goal
  }

  /** A character already in place (first snapshot, relayout). */
  static at(spot: Spot | null, t: number): Motion {
    const m = new Motion([], null)
    m.place(spot, t)
    return m
  }

  get target(): Spot | null {
    return this.goal
  }

  /** Segments, for tests and debugging. */
  get plan(): readonly Seg[] {
    return this.segs
  }

  /** Time the current plan settles (the start of its final, open-ended segment). */
  get settlesAt(): number {
    const last = this.segs[this.segs.length - 1]
    return last ? last.t0 : 0
  }

  /** An independent copy (plans can be previewed on it without touching this one). */
  clone(): Motion {
    return new Motion(
      this.segs.map((s) => ({ ...s })),
      this.goal,
    )
  }

  /** Teleport: no walking. */
  place(spot: Spot | null, t: number): void {
    this.goal = spot
    if (!spot) this.segs = [{ type: 'hidden', t0: t, t1: INF }]
    else if (spot.sit) this.segs = [{ type: 'seated', t0: t, t1: INF, spot }]
    else
      this.segs = [
        { type: 'standing', t0: t, t1: INF, x: spot.x, y: spot.y, facing: spot.facing, spot: spot.id },
      ]
  }

  private segAt(t: number): { seg: Seg; index: number } {
    for (let i = this.segs.length - 1; i >= 0; i--) {
      const s = this.segs[i] as Seg
      if (t >= s.t0) return { seg: s, index: i }
    }
    return { seg: this.segs[0] as Seg, index: 0 }
  }

  poseAt(t: number): Pose {
    return poseOf(this.segAt(t).seg, t)
  }

  /**
   * How far this character holds the door open at t (0..1): before entering, while stepping through it
   * (the scene adds a proximity rule for the rest of the walk) and after leaving.
   */
  doorAt(t: number): number {
    const { seg, index } = this.segAt(t)
    if (seg.type === 'walk') {
      if (seg.a0 === 0 && t - seg.t0 < 0.3) return 1
      if (seg.fadeOut && seg.t1 - t < 0.3) return 1
      return 0
    }
    if (seg.type !== 'hidden') return 0
    const next = this.segs[index + 1]
    if (next && next.type === 'walk' && next.a0 === 0 && next.t0 - t < DOOR_LEAD)
      return smooth(1 - (next.t0 - t) / DOOR_LEAD)
    const prev = this.segs[index - 1]
    if (prev && prev.type === 'walk' && prev.fadeOut && t - seg.t0 < 0.7)
      return 1 - smooth((t - seg.t0) / 0.7)
    return 0
  }

  /**
   * Walk to `spot` (null = leave through the door), starting at `now + delay`. Replaces whatever was
   * planned after that moment; a hop in progress finishes first and a walk in progress re-routes from where
   * the character is, keeping its speed.
   */
  goTo(spot: Spot | null, now: number, ctx: MotionCtx, delay = 0): void {
    if (spot === null && this.goal === null) return
    if (spot && this.goal && spot.id === this.goal.id) return
    this.goal = spot
    let ts = now + Math.max(0, delay)
    const { seg, index } = this.segAt(ts)
    // Drop everything planned after the active segment.
    this.segs = this.segs.slice(Math.max(0, index - 6), index + 1)
    let start: Vec2
    let v0 = 0
    let a0 = 1
    let facing = 0
    let g0 = 0
    let fromOutside = false
    switch (seg.type) {
      case 'hidden':
        if (!spot) return
        // wait behind the door while it slides open
        ts = Math.max(ts, seg.t0) + DOOR_LEAD
        seg.t1 = ts
        fromOutside = true
        start = ctx.door.outside
        a0 = 0
        facing = 0
        break
      case 'seated': {
        seg.t1 = ts
        const hop: Seg = { type: 'stand', t0: ts, t1: ts + HOP, spot: seg.spot }
        this.segs.push(hop)
        ts += HOP
        start = seg.spot.approach
        facing = poseOf(hop, ts).facing
        break
      }
      case 'standing':
        seg.t1 = ts
        start = [seg.x, seg.y]
        facing = seg.facing
        break
      case 'turn': {
        const p = poseOf(seg, ts)
        seg.t1 = ts
        start = [seg.x, seg.y]
        facing = p.facing
        break
      }
      case 'stand': {
        ts = seg.t1
        start = seg.spot.approach
        facing = poseOf(seg, seg.t1).facing
        break
      }
      case 'sit': {
        const sp = seg.spot
        this.segs.push({ type: 'stand', t0: seg.t1, t1: seg.t1 + HOP, spot: sp })
        ts = seg.t1 + HOP
        start = sp.approach
        facing = poseOf({ type: 'stand', t0: 0, t1: HOP, spot: sp }, HOP).facing
        break
      }
      case 'walk': {
        const p = walkPose(seg, ts)
        const tau = clamp(ts - seg.t0, 0, seg.prof.T)
        v0 = seg.prof.speed(tau)
        a0 = p.alpha
        start = [p.x, p.y]
        facing = p.facing
        g0 = p.gait
        // Times before the cut still evaluate the old walk; the new one takes over from here.
        seg.t1 = ts
        break
      }
    }
    const route: Vec2[] = []
    if (fromOutside) route.push(ctx.door.outside, ctx.door.inside)
    const from = fromOutside ? ctx.door.inside : start
    const dest: Vec2 = spot ? spot.approach : ctx.door.inside
    const found = findPath(ctx.nav, from, dest)
    for (const p of found.pts) {
      const last = route[route.length - 1]
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-4) route.push(p)
    }
    if (!spot) route.push(ctx.door.outside)
    if (route.length === 1) route.push(route[0] as Vec2)
    const path = makePath(route)
    if (path.len > 0.02) {
      const prof = walkProfile(path.len, v0, cruiseSpeed(path.len))
      this.segs.push({
        type: 'walk',
        t0: ts,
        t1: ts + prof.T,
        path,
        prof,
        a0,
        fadeOut: !spot,
        startFacing: facing,
        ...(g0 ? { g0 } : {}),
      })
      ts += prof.T
      const end = path.pts[path.pts.length - 1] as Vec2
      const before = pathAt(path, path.len - 0.15)
      if (Math.hypot(end[0] - before[0], end[1] - before[1]) > 1e-4)
        facing = Math.atan2(end[1] - before[1], end[0] - before[0])
    }
    if (!spot) {
      this.segs.push({ type: 'hidden', t0: ts, t1: INF })
      return
    }
    if (spot.sit) {
      this.segs.push({ type: 'sit', t0: ts, t1: ts + HOP, spot, face0: facing })
      this.segs.push({ type: 'seated', t0: ts + HOP, t1: INF, spot })
    } else {
      this.segs.push({
        type: 'turn',
        t0: ts,
        t1: ts + TURN,
        x: spot.x,
        y: spot.y,
        from: facing,
        to: spot.facing,
        spot: spot.id,
      })
      this.segs.push({
        type: 'standing',
        t0: ts + TURN,
        t1: INF,
        x: spot.x,
        y: spot.y,
        facing: spot.facing,
        spot: spot.id,
      })
    }
  }
}
