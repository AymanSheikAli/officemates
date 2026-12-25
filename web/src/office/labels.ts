// Places the name tags so that no two ever cover each other, and none hides a face. A tag sits right above
// its agent's head; when that spot is taken it moves aside a little or up a row. When there is no room at
// all it stays hidden until somebody points at the agent or zooms in, and an agent that waits for the person
// keeps at least a small round mark. Spots are kept from frame to frame, so tags do not jump around. Pure.

import type { Rect } from './iso'

export interface LabelBox {
  id: string
  /** The point just above the head, where the middle of the tag's lower edge wants to be. */
  x: number
  bottom: number
  w: number
  h: number
  /** Size of the round mark that may stand in for the name. */
  mark?: number
  /** The head itself: the tags of others stay off it. */
  face: Rect
  /**
   * `always`: somebody pointed at it. `first`: it waits for the person, so it picks before the others.
   * `room`: only where there is room. `never`: fades out.
   */
  show: 'always' | 'first' | 'room' | 'never'
  /** Walking: the tag travels with its agent, and is gone for a moment where it would cover another. */
  moving: boolean
}

export interface PlacedLabel {
  x: number
  bottom: number
  /** 0 hidden .. 1 shown. */
  alpha: number
  shown: boolean
  /** Only the round mark fits. */
  small: boolean
}

interface Memory {
  spot: number
  shown: boolean
  /** Drawn values, on their way to the spot. */
  dx: number
  lift: number
  alpha: number
  /** Until this time a tag stays where it moved to, or hidden. */
  hold: number
  seen: number
}

/** Spots to try, best first: rows up, and share of the tag's width to the side. */
const AROUND: readonly (readonly [row: number, side: number])[] = [
  [0, 0],
  [0, 0.3],
  [0, -0.3],
  [1, 0],
  [1, 0.3],
  [1, -0.3],
  [2, 0],
  [2, 0.3],
  [2, -0.3],
]
interface Spot {
  row: number
  side: number
  small: boolean
}
/** First every spot for the whole name, then the same ones for the round mark. */
const SPOTS: readonly Spot[] = [false, true].flatMap((small) =>
  AROUND.map(([row, side]) => ({ row, side, small })),
)
const HOME = SPOTS[0] as Spot

const GAP = 3
const HOLD_S = 0.8
const HIDE_S = 0.4
/** Seconds in which a tag covers most of the way to its new spot, or fades. */
const EASE_S = 0.09

const RANK = { always: 0, first: 1, room: 2, never: 3 } as const

export const overlaps = (a: Rect, b: Rect): boolean =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

export class Labels {
  private readonly memory = new Map<string, Memory>()
  private last = Number.NaN
  private frame = 0

  /** `fixed`: areas no tag may cover. `bounds`: the visible part of the pane. */
  place(
    boxes: readonly LabelBox[],
    fixed: readonly Rect[],
    bounds: Rect,
    t: number,
  ): Map<string, PlacedLabel> {
    const dt = t - this.last
    // The first frame, a jump in time or a paused clock: show the result at once.
    const instant = !(dt > 0 && dt < 0.3)
    const ease = instant ? 1 : 1 - Math.exp(-dt / EASE_S)
    this.last = t
    this.frame++
    const taken = [...fixed]
    const out = new Map<string, PlacedLabel>()
    for (const box of [...boxes].sort(order)) {
      const m = this.recall(box.id)
      if (instant) m.hold = Number.NEGATIVE_INFINITY
      const found = findSpot(box, m, { taken, boxes, bounds, t })
      if (found === null ? m.shown : found !== m.spot) m.hold = t + (found === null ? HIDE_S : HOLD_S)
      m.shown = found !== null
      if (found !== null) m.spot = found
      const spot = SPOTS[m.spot] ?? HOME
      const size = sizeOf(box, spot)
      const lift = spot.row * (size.h + GAP)
      const dx = spot.side * size.w
      // A tag that appears does so in its place. It only slides when it was already there.
      const slide = m.alpha < 0.05 || m.seen < this.frame - 1 ? 1 : ease
      m.lift += (lift - m.lift) * slide
      m.dx += (dx - m.dx) * slide
      m.alpha += ((m.shown ? 1 : 0) - m.alpha) * ease
      m.seen = this.frame
      if (m.shown) taken.push(rectAt(box, spot, bounds))
      out.set(box.id, {
        x: clampInto(box.x + m.dx, size.w, bounds),
        bottom: box.bottom - m.lift,
        alpha: m.alpha,
        shown: m.shown,
        small: spot.small,
      })
    }
    for (const [id, m] of this.memory) if (m.seen < this.frame - 1) this.memory.delete(id)
    return out
  }

  private recall(id: string): Memory {
    let m = this.memory.get(id)
    if (!m) {
      const never = Number.NEGATIVE_INFINITY
      m = { spot: 0, shown: false, dx: 0, lift: 0, alpha: 0, hold: never, seen: never }
      this.memory.set(id, m)
    }
    return m
  }
}

interface Scene {
  taken: readonly Rect[]
  boxes: readonly LabelBox[]
  bounds: Rect
  t: number
}

/** The index of the best free spot, or null when the tag has to hide. */
function findSpot(box: LabelBox, m: Memory, scene: Scene): number | null {
  const held = scene.t < m.hold
  if (box.show === 'never') return null
  const isFree = (i: number): boolean => {
    const r = rectAt(box, SPOTS[i] ?? HOME, scene.bounds)
    return r.y0 >= scene.bounds.y0 && !scene.taken.some((o) => overlaps(r, o))
  }
  if (box.moving) {
    if (box.show !== 'room') return 0
    return isFree(0) && (m.shown || !held) ? 0 : null
  }
  const indexes = SPOTS.flatMap((s, i) => (s.small && !box.mark ? [] : [i]))
  if (m.shown && m.spot > 0 && held && indexes.includes(m.spot)) indexes.unshift(m.spot)
  const free = indexes.filter(isFree)
  const clear = free.find((i) => !hidesFace(box, SPOTS[i] ?? HOME, scene))
  if (clear !== undefined) return clear
  // Better a missing name than a hidden face, except for the ones that matter right now.
  if (box.show === 'room') return null
  return free[0] ?? (box.show === 'always' ? 0 : null)
}

/** People who walk by do not count: tags would jump around them. */
function hidesFace(box: LabelBox, spot: Spot, { boxes, bounds }: Scene): boolean {
  const r = rectAt(box, spot, bounds)
  return boxes.some((o) => o.id !== box.id && !o.moving && overlaps(r, o.face))
}

/** The ones that matter first, then those that stay put; by id, so the same tags win every time. */
function order(a: LabelBox, b: LabelBox): number {
  return RANK[a.show] - RANK[b.show] || Number(a.moving) - Number(b.moving) || (a.id < b.id ? -1 : 1)
}

function sizeOf(box: LabelBox, spot: Spot): { w: number; h: number } {
  return spot.small && box.mark ? { w: box.mark, h: box.mark } : box
}

function rectAt(box: LabelBox, spot: Spot, bounds: Rect): Rect {
  const { w, h } = sizeOf(box, spot)
  const x = clampInto(box.x + spot.side * w, w, bounds)
  const y1 = box.bottom - spot.row * (h + GAP)
  return { x0: x - w / 2, x1: x + w / 2, y0: y1 - h, y1 }
}

function clampInto(x: number, w: number, bounds: Rect): number {
  const lo = bounds.x0 + w / 2
  const hi = bounds.x1 - w / 2
  return lo > hi ? (bounds.x0 + bounds.x1) / 2 : Math.min(Math.max(x, lo), hi)
}
