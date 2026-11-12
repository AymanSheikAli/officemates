// Depth sort for iso boxes: pairs whose screen rects overlap are ordered by a separating axis (x, then y,
// then z) and a DFS topological sort produces the paint order. Pure.

import type { Box3, Rect } from './iso'

export interface Drawable {
  box: Box3
  rect: Rect
  draw(): void
  /** scratch */
  deps?: Drawable[]
  mark?: number
  key?: number
}

export function cmpBoxes(A: Box3, B: Box3): number {
  const e = 1e-3
  if (A.x1 <= B.x0 + e) return -1
  if (B.x1 <= A.x0 + e) return 1
  if (A.y1 <= B.y0 + e) return -1
  if (B.y1 <= A.y0 + e) return 1
  if (A.z1 <= B.z0 + e) return -1
  if (B.z1 <= A.z0 + e) return 1
  return A.x0 + A.x1 + A.y0 + A.y1 <= B.x0 + B.x1 + B.y0 + B.y1 ? -1 : 1
}

export function depthSort(list: Drawable[]): Drawable[] {
  const n = list.length
  for (const d of list) {
    d.deps = []
    d.mark = 0
    d.key = d.box.x0 + d.box.x1 + d.box.y0 + d.box.y1
  }
  for (let i = 0; i < n; i++) {
    const a = list[i] as Drawable
    const ra = a.rect
    for (let j = i + 1; j < n; j++) {
      const b = list[j] as Drawable
      const rb = b.rect
      if (ra.x1 <= rb.x0 || rb.x1 <= ra.x0 || ra.y1 <= rb.y0 || rb.y1 <= ra.y0) continue
      if (cmpBoxes(a.box, b.box) < 0) b.deps?.push(a)
      else a.deps?.push(b)
    }
  }
  const sorted = [...list].sort((p, q) => (p.key ?? 0) - (q.key ?? 0))
  const out: Drawable[] = []
  const visit = (d: Drawable) => {
    if (d.mark) return
    d.mark = 1
    for (const e of d.deps ?? []) visit(e)
    out.push(d)
  }
  for (const d of sorted) visit(d)
  return out
}
