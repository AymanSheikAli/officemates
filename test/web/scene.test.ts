import { describe, expect, it } from 'vitest'
import { TEAM_ROOM_ID } from '../../src/shared/protocol'
import { FixtureHub } from '../../web/src/dev/fixture'
import { LOOP } from '../../web/src/dev/story'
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

  it('raises a hand for as long as a decision is open, and shows in green that it was allowed', () => {
    const { scene, id, advance } = play(24)
    const c = scene.frameAt(24).byId.get(id('db-migrator'))!
    expect(c.act).toBe('raise')
    expect(c.needs).toBe('approval')
    expect(c.ring?.kind).toBe('pending')
    advance(27.6)
    const d = scene.frameAt(27.6).byId.get(id('db-migrator'))!
    expect(d.needs).toBeNull()
    expect(d.act).toBe('approved')
    expect(d.ring?.kind).toBe('ok')
    advance(30)
    expect(scene.frameAt(30).byId.get(id('db-migrator'))?.ring).toBeNull()
  })

  it('marks a question in the own window of an agent, which nobody can decide here', () => {
    const { scene, id } = play(40)
    expect(scene.frameAt(40).byId.get(id('designer'))?.needs).toBe('input')
  })

  it('shows who speaks in a meeting, without the words', () => {
    const { scene, id } = play(24.2)
    const c = scene.frameAt(24.2).byId.get(id('frontend'))!
    expect(c.speech).toMatchObject({ kind: 'chat' })
    expect(c.act).toBe('talk')
    expect(JSON.stringify(c.speech)).not.toContain('Need total')
  })

  it('flies an envelope from agent to agent for a direct message', () => {
    const { scene, id } = play(6.5)
    expect(scene.frameAt(6.5).envelopes).toMatchObject([
      { kind: 'ask', from: id('frontend'), to: id('backend') },
    ])
  })

  it('flies one envelope to each agent the person writes to, and one back for each answer', () => {
    const { hub, store, scene, id, advance } = play(6)
    const to = [id('frontend'), id('designer')]
    for (const f of hub.handle(
      {
        t: 'operator.say',
        to: { kind: 'room', roomId: TEAM_ROOM_ID },
        recipients: to,
        text: 'How far are you?',
      },
      6,
    ))
      store.apply(f.frame, f.t, hub.wall(f.t))
    const out = scene.frameAt(6.4).envelopes.filter((e) => e.from === 'operator')
    expect(out.map((e) => e.to)).toEqual(to)
    advance(9.6)
    const back = scene.frameAt(9.6).envelopes.filter((e) => e.to === 'operator')
    expect(back).toMatchObject([{ kind: 'answer', from: id('frontend') }])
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

describe('a still office, for people who asked for less motion', () => {
  /** What a frame shows, without the moment it was made for. */
  const shown = (f: ReturnType<Scene['frameAt']>) =>
    JSON.stringify({ ...f, byId: null, monitors: [...f.monitors] })

  it('has everybody in place at once, through the whole story', () => {
    const { scene, advance } = play(0.1)
    scene.setStill(true, 0.1)
    for (let t = 0.2; t < LOOP; t += 0.2) {
      advance(t)
      const f = scene.frameAt(t)
      expect(f.envelopes, `at ${t}`).toEqual([])
      for (const c of f.chars) {
        expect(c.pose.walking || c.pose.hop || c.speech !== null, `${c.agent.name} at ${t}`).toBe(false)
        expect(c.pose.spot, `${c.agent.name} at ${t}`).toBe(scene.motionOf(c.id)?.target?.id)
      }
    }
  })

  it('looks the same until something happens', () => {
    const { scene, id } = play(0.1)
    scene.setStill(true, 0.1)
    const { scene: later, advance } = play(0.1)
    later.setStill(true, 0.1)
    advance(24)
    expect(later.frameAt(24).byId.get(id('db-migrator'))?.needs).toBe('approval')
    for (const s of [scene, later]) expect(shown(s.frameAt(24.7))).toBe(shown(s.frameAt(24)))
  })

  it('puts people who are on their way to where they go, and lets them walk again afterwards', () => {
    const { scene, id, advance } = play(15)
    expect(scene.frameAt(15).byId.get(id('frontend'))?.pose.walking).toBe(true)
    scene.setStill(true, 15)
    expect(scene.frameAt(15).byId.get(id('frontend'))?.inMeeting).toBe(true)
    advance(32)
    scene.setStill(false, 32)
    advance(36)
    const walked = [...Array(60).keys()].some((i) =>
      scene.frameAt(32 + i / 5).chars.some((c) => c.pose.walking),
    )
    expect(walked).toBe(true)
  })
})
