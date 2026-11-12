import { describe, expect, it } from 'vitest'
import { SEAT_H } from '../../web/src/office/iso'
import { buildLayout } from '../../web/src/office/layout'
import { DOOR_LEAD, HOP, Motion, type Spot, STRIDE } from '../../web/src/office/motion'
import {
  astar,
  buildNav,
  findPath,
  makePath,
  navFree,
  pathAt,
  WALK_V,
  walkProfile,
} from '../../web/src/office/nav'

const L = buildLayout({
  machines: [
    {
      deviceId: 'd_aaaaaaaaaaaaaaaa',
      name: 'a',
      platform: 'darwin',
      hostname: 'a',
      createdAt: 1,
      capacity: 2,
    },
    {
      deviceId: 'd_bbbbbbbbbbbbbbbb',
      name: 'b',
      platform: 'linux',
      hostname: 'b',
      createdAt: 2,
      capacity: 2,
    },
  ],
  rooms: 1,
})
const nav = buildNav(L)
const ctx = { nav, door: L.door }
const spot = (id: string): Spot => {
  const s = L.seats.get(id)
  if (!s) throw new Error(`no seat ${id}`)
  return { id: s.id, x: s.x, y: s.y, facing: s.facing, approach: s.approach, sit: s.kind !== 'stand' }
}
const desk = spot('desk:d_aaaaaaaaaaaaaaaa:0')
const chair = spot('room:0:n1')
const stand = spot('stand:0:1')

/** Fastest ground speed while walking (hops onto and off chairs are quicker: checked separately). */
function maxSpeed(m: Motion, t0: number, t1: number, dt = 1 / 120): number {
  let worst = 0
  let hops = 0
  let prev = m.poseAt(t0)
  for (let t = t0 + dt; t <= t1; t += dt) {
    const p = m.poseAt(t)
    if (p.visible && prev.visible) {
      const v = Math.hypot(p.x - prev.x, p.y - prev.y) / dt
      if (p.hop || prev.hop) hops = Math.max(hops, v)
      else worst = Math.max(worst, v)
    }
    prev = p
  }
  // a hop covers under a tile in HOP seconds: quick, never a jump
  expect(hops).toBeLessThan(5)
  return worst
}

describe('pathfinding', () => {
  it('routes around furniture and keeps the endpoints exact', () => {
    const from = L.door.inside
    const p = findPath(nav, from, chair.approach)
    expect(p.pts[0]).toEqual(from)
    expect(p.pts[p.pts.length - 1]).toEqual(chair.approach)
    expect(p.len).toBeGreaterThan(Math.hypot(chair.approach[0] - from[0], chair.approach[1] - from[1]) - 1e-6)
    for (let d = 0.3; d < p.len - 0.3; d += 0.1) {
      const q = pathAt(p, d)
      expect(navFree(nav, q[0], q[1]), `blocked at ${d.toFixed(1)}`).toBe(true)
    }
  })

  it('falls back to a straight line when the goal is unreachable', () => {
    const boxed = buildNav({ W: 10, D: 10, blockers: [[4, 6, -1, 11]] })
    const pts = astar(boxed, 1, 5, 9, 5)
    expect(pts).toEqual([
      [1, 5],
      [9, 5],
    ])
  })

  it('profiles walks: accelerate, cruise, decelerate, and carry speed into a re-route', () => {
    const prof = walkProfile(10)
    expect(prof.dist(prof.T)).toBeCloseTo(10)
    expect(prof.speed(0)).toBe(0)
    expect(prof.speed(prof.T / 2)).toBeCloseTo(WALK_V)
    expect(prof.speed(prof.T)).toBeCloseTo(0)
    const short = walkProfile(0.4)
    expect(short.dist(short.T)).toBeCloseTo(0.4)
    expect(Math.max(...[0.1, 0.2, 0.3].map((f) => short.speed(short.T * f)))).toBeLessThan(WALK_V)
    const carried = walkProfile(5, WALK_V)
    expect(carried.speed(0)).toBeCloseTo(WALK_V)
    const brake = walkProfile(0.1, WALK_V)
    expect(brake.dist(brake.T)).toBeCloseTo(0.1)
    const p = makePath([
      [0, 0],
      [3, 4],
    ])
    expect(p.len).toBe(5)
    expect(pathAt(p, 2.5)).toEqual([1.5, 2])
  })
})

describe('character motion', () => {
  it('starts seated or hidden without moving', () => {
    const m = Motion.at(desk, 0)
    const p = m.poseAt(5)
    expect(p.sit).toBe(1)
    expect(p.z).toBeCloseTo(SEAT_H)
    expect([p.x, p.y]).toEqual([desk.x, desk.y])
    expect(Motion.at(null, 0).poseAt(3).visible).toBe(false)
  })

  it('enters through the door after it opens, walks, then sits facing the desk', () => {
    const m = Motion.at(null, 0)
    m.goTo(desk, 1, ctx)
    expect(m.doorAt(1)).toBe(0)
    expect(m.doorAt(1 + DOOR_LEAD * 0.9)).toBeGreaterThan(0.8)
    expect(m.poseAt(1 + DOOR_LEAD * 0.5).visible).toBe(false)
    const enter = m.poseAt(1 + DOOR_LEAD + 0.05)
    expect(enter.visible).toBe(true)
    expect(enter.alpha).toBeLessThan(0.5)
    expect(enter.x).toBeLessThan(1)
    expect(m.plan.map((s) => s.type)).toEqual(['hidden', 'walk', 'sit', 'seated'])
    const end = m.settlesAt
    const mid = m.poseAt((1 + DOOR_LEAD + end) / 2)
    expect(mid.walking).toBe(true)
    expect(mid.gait).toBeGreaterThan(0)
    const seated = m.poseAt(end + 0.01)
    expect(seated.seated?.id).toBe(desk.id)
    expect(seated.facing).toBeCloseTo(desk.facing)
    expect(maxSpeed(m, 1, end + 1)).toBeLessThan(WALK_V * 1.35)
  })

  it('stands up, walks to the meeting and sits, without teleporting', () => {
    const m = Motion.at(desk, 0)
    m.goTo(chair, 10, ctx)
    expect(m.plan.slice(-5).map((s) => s.type)).toEqual(['seated', 'stand', 'walk', 'sit', 'seated'])
    const up = m.poseAt(10 + HOP / 2)
    expect(up.hop).toBe(true)
    expect(up.z).toBeGreaterThan(0)
    expect(m.poseAt(m.settlesAt + 0.1).seated?.id).toBe(chair.id)
    expect(maxSpeed(m, 9, m.settlesAt + 1)).toBeLessThan(WALK_V * 1.35)
  })

  it('re-routes mid-walk from where it is, keeping speed', () => {
    const m = Motion.at(desk, 0)
    m.goTo(chair, 0, ctx)
    const walk = m.plan.find((s) => s.type === 'walk')
    if (!walk) throw new Error('no walk')
    const cut = (walk.t0 + walk.t1) / 2
    const before = m.poseAt(cut - 0.001)
    m.goTo(stand, cut, ctx)
    const after = m.poseAt(cut + 0.001)
    expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(0.05)
    expect(after.walking).toBe(true)
    expect(after.speed).toBeGreaterThan(0.5)
    const done = m.poseAt(m.settlesAt + 0.5)
    expect(done.spot).toBe(stand.id)
    expect(done.sit).toBe(0)
    expect(done.facing).toBeCloseTo(stand.facing)
    expect(maxSpeed(m, 0, m.settlesAt + 1)).toBeLessThan(WALK_V * 1.35)
  })

  it('finishes a hop before walking when the goal changes mid-hop', () => {
    const m = Motion.at(desk, 0)
    m.goTo(chair, 0, ctx)
    m.goTo(stand, HOP * 0.4, ctx)
    const types = m.plan.map((s) => s.type)
    expect(types.slice(-4)).toEqual(['stand', 'walk', 'turn', 'standing'])
    expect(m.poseAt(HOP * 0.7).hop).toBe(true)
  })

  it('walks out through the door and disappears, and ignores repeated goals', () => {
    const m = Motion.at(desk, 0)
    m.goTo(null, 2, ctx)
    const n = m.plan.length
    m.goTo(null, 3, ctx)
    expect(m.plan.length).toBe(n)
    const last = m.plan[m.plan.length - 1]
    expect(last?.type).toBe('hidden')
    const t = m.settlesAt
    expect(m.poseAt(t - 0.02).alpha).toBeLessThan(0.15)
    expect(m.poseAt(t + 0.01).visible).toBe(false)
    expect(m.doorAt(t + 0.1)).toBeGreaterThan(0.5)
    expect(m.doorAt(t + 1)).toBe(0)
    m.goTo(desk, t + 2, ctx)
    expect(m.poseAt(m.settlesAt + 0.1).seated?.id).toBe(desk.id)
  })

  it('holds the door fully open on the frames a walker steps through it (no one-frame slam)', () => {
    const m = Motion.at(null, 0)
    m.goTo(desk, 1, ctx)
    const enter = m.plan.find((s) => s.type === 'walk')
    if (enter?.type !== 'walk') throw new Error('no entry walk')
    for (const t of [enter.t0 - 0.001, enter.t0, enter.t0 + 0.002, enter.t0 + 0.012, enter.t0 + 0.2])
      expect(m.doorAt(t), `t=${t}`).toBeGreaterThan(0.95)
    m.goTo(null, m.settlesAt + 2, ctx)
    const exit = [...m.plan].reverse().find((s) => s.type === 'walk')
    if (exit?.type !== 'walk') throw new Error('no exit walk')
    for (const t of [exit.t1 - 0.2, exit.t1 - 0.012, exit.t1 - 0.001, exit.t1, exit.t1 + 0.002])
      expect(m.doorAt(t), `t=${t}`).toBeGreaterThan(0.95)
  })

  it('walks at an unhurried pace: about three steps a second', () => {
    const cadence = WALK_V / STRIDE
    expect(WALK_V).toBeGreaterThanOrEqual(1.6)
    expect(WALK_V).toBeLessThanOrEqual(1.85)
    expect(cadence).toBeGreaterThan(2.8)
    expect(cadence).toBeLessThan(3.6)
  })

  it('carries the gait phase through a re-route so the feet do not skip', () => {
    const m = Motion.at(desk, 0)
    m.goTo(chair, 0, ctx)
    const walk = m.plan.find((s) => s.type === 'walk')
    if (!walk) throw new Error('no walk')
    const cut = (walk.t0 + walk.t1) / 2
    const before = m.poseAt(cut - 1e-4).gait
    m.goTo(stand, cut, ctx)
    expect(Math.abs(m.poseAt(cut + 1e-4).gait - before)).toBeLessThan(0.05)
  })

  it('staggers departures with a delay', () => {
    const m = Motion.at(desk, 0)
    m.goTo(chair, 5, ctx, 0.84)
    expect(m.poseAt(5.5).seated?.id).toBe(desk.id)
    expect(m.poseAt(5.84 + HOP / 2).hop).toBe(true)
  })
})
