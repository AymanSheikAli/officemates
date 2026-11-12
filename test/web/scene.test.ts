import { describe, expect, it } from 'vitest'
import { FixtureHub, LOOP } from '../../web/src/dev/fixture'
import { deskSeatId } from '../../web/src/office/layout'
import { pathAt } from '../../web/src/office/nav'
import { DOOR_GAP, Scene } from '../../web/src/office/scene'
import { Store } from '../../web/src/state/store'

/** Plays the fixture into a store + scene the same way the app does, in small time steps. */
function play(until: number, step = 1 / 30) {
  const hub = new FixtureHub()
  const store = new Store()
  const scene = new Scene((t) => hub.wall(t))
  store.subscribe((state, ev) => scene.onEvent(state, ev, ev?.at ?? 0))
  let t = 0
  const advance = (to: number) => {
    for (; t <= to + 1e-9; t += step) for (const f of hub.advance(t)) store.apply(f.frame, f.t, hub.wall(f.t))
  }
  advance(until)
  return { hub, store, scene, advance, id: (k: string) => hub.agentId(k) }
}

describe('scene driven by fixture frames', () => {
  it('seats the agents that are online at the first snapshot without walking', () => {
    const { scene, id } = play(0.2)
    const f = scene.frameAt(0.2)
    const frontend = f.byId.get(id('frontend'))
    expect(frontend?.pose.seated?.id).toMatch(/^desk:/)
    expect(frontend?.atDesk).toBe(true)
    expect(f.byId.has(id('reviewer'))).toBe(false)
  })

  it('walks a newly online agent in through the door to its desk', () => {
    const { scene, id, store } = play(12)
    const reviewer = store.get().agents.get(id('reviewer'))!
    const motion = scene.motionOf(id('reviewer'))!
    const plan = motion.plan.map((s) => s.type)
    expect(plan).toContain('walk')
    const early = motion.poseAt(1.25)
    expect(early.x).toBeLessThan(0.6)
    expect(early.alpha).toBeLessThan(0.5)
    const settled = motion.poseAt(motion.settlesAt + 0.1)
    expect(settled.seated?.id).toBe(deskSeatId(reviewer.deviceId, reviewer.seat))
  })

  it('moves meeting members into the room and back to their desks after it ends', () => {
    const { scene, id, advance } = play(23.6)
    const f20 = scene.frameAt(23.6)
    for (const k of ['backend', 'frontend', 'reviewer']) {
      const c = f20.byId.get(id(k))!
      expect(c.inMeeting, k).toBe(true)
      expect(c.pose.seated?.id ?? c.pose.spot).toMatch(/^room:0:/)
    }
    expect(f20.rooms[0]?.meeting?.topic).toBe('Orders API')
    expect(f20.rooms[0]?.members).toBe(3)
    advance(45)
    const f40 = scene.frameAt(45)
    for (const k of ['backend', 'frontend']) expect(f40.byId.get(id(k))?.atDesk, k).toBe(true)
  })

  it('raises a hand with an approval card, then shows APPROVED in green', () => {
    const { scene, id, advance } = play(24)
    const c = scene.frameAt(24).byId.get(id('db-migrator'))!
    expect(c.act).toBe('raise')
    expect(c.card?.status).toBe('pending')
    expect(c.card?.blocking).toBe(true)
    expect(c.card?.command).toContain('ALTER TABLE orders')
    expect(c.ring?.kind).toBe('pending')
    advance(27.6)
    const d = scene.frameAt(27.6).byId.get(id('db-migrator'))!
    expect(d.card?.status).toBe('allowed')
    expect(d.ring?.kind).toBe('ok')
    advance(30)
    expect(scene.frameAt(30).byId.get(id('db-migrator'))?.card).toBeNull()
  })

  it('pops speech bubbles for meeting messages and flies envelopes for DMs', () => {
    const { scene, id } = play(24.2)
    expect(scene.frameAt(24.2).byId.get(id('frontend'))?.bubble?.text).toContain('Need total')
    const p = play(6.5)
    const env = p.scene.frameAt(6.5).envelopes
    expect(env).toHaveLength(1)
    expect(env[0]?.kind).toBe('ask')
    expect(env[0]?.from).toBe(p.id('frontend'))
  })

  it('dozes an agent that has been idle for two minutes and wakes it with a stretch', () => {
    const { scene, id, advance } = play(10)
    expect(scene.frameAt(10).byId.get(id('db-migrator'))?.act).toBe('sleep')
    advance(19.3)
    expect(scene.frameAt(19.3).byId.get(id('db-migrator'))?.act).toBe('wake')
  })

  it('walks an agent out through the door when it goes offline', () => {
    const { scene, id, advance, hub } = play(46)
    advance(LOOP - 0.5)
    const m = scene.motionOf(id('reviewer'))!
    expect(m.target).toBeNull()
    expect(m.settlesAt).toBeLessThan(LOOP + 1.2)
    const before = m.poseAt(m.settlesAt - 0.05)
    expect(before.x).toBeLessThan(0.3)
    expect(before.alpha).toBeLessThan(0.2)
    expect(m.poseAt(m.settlesAt + 0.01).visible).toBe(false)
    void hub
  })

  it('keeps the door open on the frames the reviewer appears and disappears', () => {
    const { scene, id, advance } = play(13)
    const enter = scene.motionOf(id('reviewer'))?.plan.find((s) => s.type === 'walk' && s.a0 === 0)
    if (enter?.type !== 'walk') throw new Error('no entry walk')
    for (const t of [enter.t0, enter.t0 + 0.004, enter.t0 + 0.012, enter.t0 + 0.02])
      expect(scene.frameAt(t).door, `enter t=${t}`).toBeGreaterThan(0.95)
    advance(LOOP - 0.2)
    const exit = scene.motionOf(id('reviewer'))?.plan.find((s) => s.type === 'walk' && s.fadeOut)
    if (exit?.type !== 'walk') throw new Error('no exit walk')
    for (const t of [exit.t1 - 0.02, exit.t1 - 0.01, exit.t1 - 0.001, exit.t1, exit.t1 + 0.01])
      expect(scene.frameAt(t).door, `exit t=${t}`).toBeGreaterThan(0.95)
  })

  it('spaces a group out at the meeting room door, going in and coming out', () => {
    const { scene, id, advance } = play(13.1)
    const room = scene.layout.rooms[0]
    if (!room) throw new Error('no room')
    const crossings = (entering: boolean) =>
      ['backend', 'frontend', 'reviewer']
        .map((k) => {
          const m = scene.motionOf(id(k))
          const walk = [...(m?.plan ?? [])].reverse().find((s) => s.type === 'walk')
          if (walk?.type !== 'walk') return null
          for (let d = 0; d <= walk.path.len; d += 0.02) {
            const p = pathAt(walk.path, d)
            const inside = p[1] < room.y1 - 0.05 && p[0] > room.x0 && p[0] < room.x1
            if (inside === entering) {
              let lo = 0
              let hi = walk.prof.T
              for (let i = 0; i < 40; i++) {
                const mid = (lo + hi) / 2
                if (walk.prof.dist(mid) < d) lo = mid
                else hi = mid
              }
              return walk.t0 + hi
            }
          }
          return null
        })
        .filter((x): x is number => x !== null)
        .sort((a, b) => a - b)
    const gaps = (xs: number[]) => xs.slice(1).map((x, i) => x - (xs[i] as number))
    const into = crossings(true)
    expect(into).toHaveLength(3)
    for (const g of gaps(into)) expect(g).toBeGreaterThanOrEqual(DOOR_GAP - 0.02)
    advance(34.4)
    const out = crossings(false)
    expect(out).toHaveLength(3)
    for (const g of gaps(out)) expect(g).toBeGreaterThanOrEqual(DOOR_GAP - 0.02)
  })

  it('evaluates a jump to any time the same way as playing up to it', () => {
    const a = play(26.4, 1 / 30)
    const b = play(26.4, 0.5)
    const pa = a.scene.frameAt(26.4).byId.get(a.id('reviewer'))!.pose
    const pb = b.scene.frameAt(26.4).byId.get(b.id('reviewer'))!.pose
    expect(pa.x).toBeCloseTo(pb.x, 6)
    expect(pa.y).toBeCloseTo(pb.y, 6)
  })
})
