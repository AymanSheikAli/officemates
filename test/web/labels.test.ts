import { describe, expect, it } from 'vitest'
import type { Rect } from '../../web/src/office/iso'
import { type LabelBox, Labels } from '../../web/src/office/labels'

const PANE: Rect = { x0: 0, x1: 600, y0: 0, y1: 400 }

const AWAY: Rect = { x0: -9, x1: -9, y0: -9, y1: -9 }

const box = (id: string, x: number, bottom: number, extra: Partial<LabelBox> = {}): LabelBox => ({
  id,
  x,
  bottom,
  w: 90,
  h: 20,
  face: AWAY,
  show: 'room',
  moving: false,
  ...extra,
})

/** The face right under the spot above it. */
const faceAt = (x: number, bottom: number): Rect => ({
  x0: x - 8,
  x1: x + 8,
  y0: bottom + 4,
  y1: bottom + 20,
})

function rects(labels: Labels, boxes: LabelBox[], t: number, fixed: Rect[] = []): Map<string, Rect> {
  const out = new Map<string, Rect>()
  for (const [id, p] of labels.place(boxes, fixed, PANE, t)) {
    const b = boxes.find((x) => x.id === id)!
    const [w, h] = p.small && b.mark ? [b.mark, b.mark] : [b.w, b.h]
    if (p.shown) out.set(id, { x0: p.x - w / 2, x1: p.x + w / 2, y0: p.bottom - h, y1: p.bottom })
  }
  return out
}

const overlap = (a: Rect, b: Rect) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

describe('name tags', () => {
  it('never cover each other, however crowded the office is', () => {
    let seed = 7
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    for (let round = 0; round < 60; round++) {
      const boxes = Array.from({ length: 30 }, (_, i) =>
        box(`a${i}`, rnd() * 600, 40 + rnd() * 340, { w: 50 + rnd() * 90 }),
      )
      const shown = [...rects(new Labels(), boxes, 0).values()]
      expect(shown.length).toBeGreaterThan(5)
      for (let i = 0; i < shown.length; i++)
        for (let j = i + 1; j < shown.length; j++)
          expect(overlap(shown[i]!, shown[j]!), `round ${round}`).toBe(false)
    }
  })

  it('moves the second of two neighbours aside, or up when that is not enough', () => {
    const near = rects(new Labels(), [box('a', 300, 200), box('b', 370, 200)], 0)
    expect(near.get('a')).toMatchObject({ x0: 255, y1: 200 })
    expect(near.get('b')).toMatchObject({ x0: 352, y1: 200 })
    const close = rects(new Labels(), [box('a', 300, 200), box('b', 310, 200)], 0)
    expect(close.get('b')).toMatchObject({ x0: 265, y1: 177 })
  })

  it('never hides the face of somebody else', () => {
    const behind = box('behind', 300, 160, { face: faceAt(300, 160) })
    const front = box('front', 300, 184, { face: faceAt(300, 184) })
    const at = rects(new Labels(), [behind, front], 0)
    for (const [id, rect] of at)
      for (const other of [behind, front])
        if (other.id !== id) expect(overlap(rect, other.face), `${id} over ${other.id}`).toBe(false)
  })

  it('always shows the one pointed at, and keeps off fixed signs', () => {
    const pile = Array.from({ length: 9 }, (_, i) => box(`a${i}`, 300, 200))
    const crowd = rects(new Labels(), pile, 0)
    expect(crowd.size).toBeLessThan(9)
    expect(crowd.has('a8')).toBe(false)
    const pointed = pile.map((b) => (b.id === 'a8' ? { ...b, show: 'always' as const } : b))
    expect(rects(new Labels(), pointed, 0).get('a8')).toMatchObject({ x0: 255, y1: 200 })
    const sign: Rect = { x0: 260, x1: 340, y0: 170, y1: 205 }
    const beside = rects(new Labels(), [box('a', 300, 200)], 0, [sign]).get('a')
    expect(beside && overlap(beside, sign)).toBe(false)
  })

  it('lets the ones that wait for the person choose first', () => {
    const at = rects(new Labels(), [box('a', 300, 200), box('z', 300, 200, { show: 'first' })], 0)
    expect(at.get('z')).toMatchObject({ x0: 255, y1: 200 })
    expect(at.get('a')?.y1).toBe(177)
  })

  it('leaves a small mark over somebody who waits when there is no room for the name', () => {
    const wall: Rect = { x0: 0, x1: 290, y0: 0, y1: 400 }
    const other: Rect = { x0: 330, x1: 600, y0: 0, y1: 400 }
    const waits = box('z', 310, 200, { show: 'first', mark: 18 })
    const at = rects(new Labels(), [waits], 0, [wall, other]).get('z')
    expect(at).toMatchObject({ x0: 301, x1: 319, y1: 200 })
    expect(rects(new Labels(), [{ ...waits, show: 'room', mark: undefined }], 0, [wall, other]).size).toBe(0)
  })

  it('hides the tag of somebody who walks by where it would cover another', () => {
    const labels = new Labels()
    const seen: { x: number; shown: boolean }[] = []
    let t = 0
    for (let x = 60; x < 540; x += 2, t += 0.02) {
      const walker = box('walker', x, 200, { moving: true })
      const at = labels.place([box('desk', 300, 200), walker], [], PANE, t)
      expect(at.get('desk')).toMatchObject({ x: 300, bottom: 200, shown: true })
      seen.push({ x, shown: at.get('walker')?.shown ?? false })
    }
    for (const s of seen) if (Math.abs(s.x - 300) < 90) expect(s.shown, `at ${s.x}`).toBe(false)
    expect(seen[0]?.shown).toBe(true)
    expect(seen.at(-1)?.shown).toBe(true)
    // It goes and comes back once. It does not blink.
    expect(seen.filter((s, i) => i > 0 && s.shown !== seen[i - 1]?.shown).length).toBe(2)
  })

  it('shows no name while the camera is far away, except the ones that matter', () => {
    const boxes = [
      box('a', 100, 200, { show: 'never' }),
      box('b', 300, 200, { show: 'first' }),
      box('c', 500, 200, { show: 'always' }),
    ]
    expect([...rects(new Labels(), boxes, 0).keys()].sort()).toEqual(['b', 'c'])
  })

  it('stays inside the pane', () => {
    const at = rects(new Labels(), [box('left', 5, 200), box('right', 598, 200)], 0)
    expect(at.get('left')?.x0).toBe(0)
    expect(at.get('right')?.x1).toBe(600)
  })

  it('stays in its spot for a moment when a better one becomes free, so nothing flickers', () => {
    const labels = new Labels()
    const pair = [box('a', 300, 200), box('b', 310, 200)]
    for (let t = 0; t < 0.2; t += 0.02) labels.place(pair, [], PANE, t)
    const apart = [box('a', 100, 200), box('b', 310, 200)]
    expect(labels.place(apart, [], PANE, 0.22).get('b')?.bottom).toBeCloseTo(177, 0)
    let last = 0
    for (let t = 0.24; t < 3; t += 0.02) last = labels.place(apart, [], PANE, t).get('b')?.bottom ?? 0
    expect(last).toBeCloseTo(200, 1)
  })

  it('appears in its place and fades out where it was', () => {
    const labels = new Labels()
    const pair = [box('a', 300, 200), box('b', 310, 200, { show: 'never' })]
    for (let t = 0; t < 0.2; t += 0.02) labels.place(pair, [], PANE, t)
    const first = labels.place([box('a', 300, 200), box('b', 310, 200)], [], PANE, 0.2).get('b')
    expect(first?.bottom).toBe(177)
    expect(first?.alpha).toBeGreaterThan(0)
    expect(first?.alpha).toBeLessThan(0.5)
  })
})
