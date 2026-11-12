import { describe, expect, it } from 'vitest'
import { CHAR_SCALE, footAt, rigChar } from '../../web/src/office/character'
import type { CharFrame, Frame, Rig } from '../../web/src/office/frame'
import { P } from '../../web/src/office/iso'
import { STRIDE } from '../../web/src/office/motion'

/** Rig of a character walking at full speed along `facing`, `d` tiles from (5, 5). */
function walkRig(facing: number, d: number): { rig: Rig; root: [number, number] } {
  const x = 5 + Math.cos(facing) * d
  const y = 5 + Math.sin(facing) * d
  const pose = {
    x,
    y,
    z: 0,
    facing,
    sit: 0,
    walking: true,
    gait: (d / STRIDE) * Math.PI,
    speed: 1,
    hop: false,
    hopU: 0,
    alpha: 1,
    visible: true,
    spot: null,
    seated: null,
  }
  const c = {
    id: 'a',
    look: { idx: 0, color: '#e07a5f', skin: '#f5d0b5', hair: '#5a3a2a', acc: 'tuft' },
    pose,
    act: 'walk',
    actU: 0,
    glance: 0,
  } as unknown as CharFrame
  const F = { t: 1, chars: [c] } as unknown as Frame
  return { rig: rigChar(F, c), root: P(x, y, 0) }
}

const FACINGS = [0, Math.PI / 2, Math.PI, -Math.PI / 2, -Math.PI / 4, (3 * Math.PI) / 4, 0.4]

describe('walk cycle', () => {
  it('keeps a planted foot still on the floor (no sliding)', () => {
    for (const facing of FACINGS) {
      for (const foot of [0, 1] as const) {
        let anchor: [number, number] | null = null
        let worst = 0
        // two full cycles in small steps
        for (let i = 0; i <= 400; i++) {
          const d = (i / 400) * 4 * STRIDE
          const { rig, root } = walkRig(facing, d)
          const f = rig.feet[foot]
          const world: [number, number] = [root[0] + f[0] * CHAR_SCALE, root[1] + f[1] * CHAR_SCALE]
          if (f[2] > 1e-6) {
            anchor = null
            continue
          }
          if (!anchor) anchor = world
          worst = Math.max(worst, Math.hypot(world[0] - anchor[0], world[1] - anchor[1]))
        }
        expect(worst, `facing ${facing.toFixed(2)} foot ${foot}`).toBeLessThan(0.6)
      }
    }
  })

  it('swings each arm against its own leg', () => {
    for (const facing of FACINGS) {
      // left foot fully ahead at heel strike (g = 0), right foot ahead half a cycle later
      for (const [g, leftAhead] of [
        [0, true],
        [Math.PI, false],
      ] as const) {
        const { rig } = walkRig(facing, (g / Math.PI) * STRIDE)
        const along = (h: [number, number], s: [number, number]) =>
          (h[0] - s[0]) * rig.fx + (h[1] - s[1]) * rig.fy
        const left = along(rig.hL, rig.shL)
        const right = along(rig.hR, rig.shR)
        if (leftAhead) expect(left, `facing ${facing}`).toBeLessThan(right)
        else expect(left, `facing ${facing}`).toBeGreaterThan(right)
      }
    }
  })

  it('rises as the legs pass and dips just after a heel strike', () => {
    const height = (g: number) => walkRig(0, (g / Math.PI) * STRIDE).rig.bodyBottom
    // heel strikes at g = 0 and PI, legs pass at PI/2 and 3PI/2 (mid stance)
    const samples = Array.from({ length: 200 }, (_, i) => (i / 200) * 2 * Math.PI)
    const highest = samples.reduce((a, b) => (height(b) < height(a) ? b : a))
    const lowest = samples.reduce((a, b) => (height(b) > height(a) ? b : a))
    const nearest = (x: number, targets: number[]) =>
      Math.min(...targets.map((t) => Math.abs(Math.atan2(Math.sin(x - t), Math.cos(x - t)))))
    expect(nearest(highest, [Math.PI / 2 + 0.3, (3 * Math.PI) / 2 + 0.3])).toBeLessThan(0.1)
    expect(nearest(lowest, [0.3, Math.PI + 0.3])).toBeLessThan(0.1)
  })

  it('lifts only the swinging foot, and the feet alternate', () => {
    for (let i = 0; i < 64; i++) {
      const g = (i / 64) * 2 * Math.PI
      const l = footAt(g, 0)
      const r = footAt(g, 0.5)
      expect(l.lift > 0 && r.lift > 0).toBe(false)
      expect(Math.abs(l.fwd)).toBeLessThanOrEqual(1 + 1e-9)
    }
  })
})
