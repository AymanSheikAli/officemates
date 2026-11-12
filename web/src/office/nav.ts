// Walkability grid + A*. Quarter-tile cells; furniture footprints are inflated by the agent radius, then A*
// (8-way, no corner cutting) finds a route and string-pulling + Chaikin rounding make it look walked. Pure.

import { clamp, lerp, type Vec2 } from './math'

export const NAV_RES = 0.25
export const AGENT_R = 0.26
/** Cruise walking speed in tiles per second and the time to reach it: an unhurried office stroll. */
export const WALK_V = 1.8
export const WALK_ACC_T = 0.38

export interface Nav {
  cols: number
  rows: number
  res: number
  /** 1 = blocked */
  g: Uint8Array
}

export interface NavInput {
  W: number
  D: number
  blockers: readonly (readonly [number, number, number, number])[]
}

export function buildNav(input: NavInput): Nav {
  const cols = Math.ceil(input.W / NAV_RES)
  const rows = Math.ceil(input.D / NAV_RES)
  const g = new Uint8Array(cols * rows)
  const block = (x0: number, x1: number, y0: number, y1: number, R = AGENT_R) => {
    const c0 = Math.max(0, Math.floor((x0 - R) / NAV_RES))
    const c1 = Math.min(cols - 1, Math.floor((x1 + R) / NAV_RES))
    const r0 = Math.max(0, Math.floor((y0 - R) / NAV_RES))
    const r1 = Math.min(rows - 1, Math.floor((y1 + R) / NAV_RES))
    for (let j = r0; j <= r1; j++) {
      for (let i = c0; i <= c1; i++) {
        const cx = (i + 0.5) * NAV_RES
        const cy = (j + 0.5) * NAV_RES
        if (cx > x0 - R && cx < x1 + R && cy > y0 - R && cy < y1 + R) g[j * cols + i] = 1
      }
    }
  }
  block(-1, input.W + 1, -1, 0)
  block(-1, 0, -1, input.D + 1)
  block(-1, input.W + 1, input.D, input.D + 1, 0.3)
  block(input.W, input.W + 1, -1, input.D + 1, 0.3)
  for (const f of input.blockers) block(f[0], f[1], f[2], f[3])
  return { cols, rows, res: NAV_RES, g }
}

export function navFree(nav: Nav, x: number, y: number): boolean {
  const i = Math.floor(x / nav.res)
  const j = Math.floor(y / nav.res)
  return i >= 0 && j >= 0 && i < nav.cols && j < nav.rows && !nav.g[j * nav.cols + i]
}

function nearestFreeCell(nav: Nav, i: number, j: number): [number, number] {
  for (let r = 0; r < 24; r++) {
    for (let dj = -r; dj <= r; dj++) {
      for (let di = -r; di <= r; di++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue
        const a = i + di
        const b = j + dj
        if (a >= 0 && b >= 0 && a < nav.cols && b < nav.rows && !nav.g[b * nav.cols + a]) return [a, b]
      }
    }
  }
  return [i, j]
}

const D8: [number, number, number][] = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
]

/** Grid A*. Returns the cell-centre route from start to end (endpoints replaced by the exact points). */
export function astar(nav: Nav, sx: number, sy: number, ex: number, ey: number): Vec2[] {
  const { cols, rows, g, res } = nav
  const N = cols * rows
  const cell = (x: number, y: number): [number, number] => [
    clamp(Math.floor(x / res), 0, cols - 1),
    clamp(Math.floor(y / res), 0, rows - 1),
  ]
  let [si, sj] = cell(sx, sy)
  let [ei, ej] = cell(ex, ey)
  if (g[sj * cols + si]) [si, sj] = nearestFreeCell(nav, si, sj)
  if (g[ej * cols + ei]) [ei, ej] = nearestFreeCell(nav, ei, ej)
  const start = sj * cols + si
  const goal = ej * cols + ei
  const gs = new Float32Array(N).fill(Number.POSITIVE_INFINITY)
  const came = new Int32Array(N).fill(-1)
  const closed = new Uint8Array(N)
  const heap: number[] = []
  const hf: number[] = []
  const swap = (a: number, b: number) => {
    const t = heap[a] as number
    heap[a] = heap[b] as number
    heap[b] = t
    const u = hf[a] as number
    hf[a] = hf[b] as number
    hf[b] = u
  }
  const push = (n: number, f: number) => {
    heap.push(n)
    hf.push(f)
    let k = heap.length - 1
    while (k > 0) {
      const p = (k - 1) >> 1
      if ((hf[p] as number) <= (hf[k] as number)) break
      swap(p, k)
      k = p
    }
  }
  const pop = (): number => {
    const top = heap[0] as number
    const ln = heap.pop() as number
    const lf = hf.pop() as number
    if (heap.length) {
      heap[0] = ln
      hf[0] = lf
      let k = 0
      for (;;) {
        const l = 2 * k + 1
        const r = l + 1
        let m = k
        if (l < heap.length && (hf[l] as number) < (hf[m] as number)) m = l
        if (r < heap.length && (hf[r] as number) < (hf[m] as number)) m = r
        if (m === k) break
        swap(m, k)
        k = m
      }
    }
    return top
  }
  const h = (n: number) => {
    const dx = Math.abs((n % cols) - ei)
    const dy = Math.abs(((n / cols) | 0) - ej)
    return dx + dy + (Math.SQRT2 - 2) * Math.min(dx, dy)
  }
  gs[start] = 0
  push(start, h(start))
  while (heap.length) {
    const n = pop()
    if (n === goal) break
    if (closed[n]) continue
    closed[n] = 1
    const i = n % cols
    const j = (n / cols) | 0
    for (const [di, dj, c] of D8) {
      const a = i + di
      const b = j + dj
      if (a < 0 || b < 0 || a >= cols || b >= rows) continue
      const m = b * cols + a
      if (g[m] || closed[m]) continue
      if (di && dj && (g[j * cols + a] || g[b * cols + i])) continue
      const ng = (gs[n] as number) + c
      if (ng < (gs[m] as number)) {
        gs[m] = ng
        came[m] = n
        push(m, ng + h(m))
      }
    }
  }
  if (came[goal] === -1 && goal !== start)
    return [
      [sx, sy],
      [ex, ey],
    ]
  const cells: number[] = []
  let n = goal
  while (n !== -1) {
    cells.push(n)
    if (n === start) break
    n = came[n] as number
  }
  cells.reverse()
  const pts: Vec2[] = cells.map((m) => [((m % cols) + 0.5) * res, (((m / cols) | 0) + 0.5) * res])
  pts[0] = [sx, sy]
  pts[pts.length - 1] = [ex, ey]
  if (pts.length === 1) pts.push([ex, ey])
  return pts
}

export function lineFree(nav: Nav, a: Vec2, b: Vec2): boolean {
  const d = Math.hypot(b[0] - a[0], b[1] - a[1])
  const n = Math.max(1, Math.ceil(d / 0.05))
  for (let k = 0; k <= n; k++) {
    const t = k / n
    if (!navFree(nav, lerp(a[0], b[0], t), lerp(a[1], b[1], t))) return false
  }
  return true
}

export function stringPull(nav: Nav, pts: Vec2[]): Vec2[] {
  const first = pts[0]
  if (!first) return pts
  const out: Vec2[] = [first]
  let i = 0
  while (i < pts.length - 1) {
    let j = pts.length - 1
    while (j > i + 1 && !lineFree(nav, pts[i] as Vec2, pts[j] as Vec2)) j--
    out.push(pts[j] as Vec2)
    i = j
  }
  return out
}

export function chaikin(nav: Nav, input: Vec2[], iters: number): Vec2[] {
  let pts = input
  for (let k = 0; k < iters; k++) {
    if (pts.length < 3) return pts
    const out: Vec2[] = [pts[0] as Vec2]
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i] as Vec2
      const b = pts[i + 1] as Vec2
      if (i > 0) out.push([lerp(a[0], b[0], 0.25), lerp(a[1], b[1], 0.25)])
      if (i < pts.length - 2) out.push([lerp(a[0], b[0], 0.75), lerp(a[1], b[1], 0.75)])
    }
    out.push(pts[pts.length - 1] as Vec2)
    // Rounding must not cut through furniture; keep the last safe version (endpoints may sit in blocked
    // cells next to chairs, so only interior segments are checked).
    let ok = true
    for (let i = 1; i < out.length - 2 && ok; i++) ok = lineFree(nav, out[i] as Vec2, out[i + 1] as Vec2)
    if (!ok) return pts
    pts = out
  }
  return pts
}

export interface Path {
  pts: Vec2[]
  cum: number[]
  len: number
}

export function makePath(pts: Vec2[]): Path {
  const cum = [0]
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1] as Vec2
    const b = pts[i] as Vec2
    cum.push((cum[i - 1] as number) + Math.hypot(b[0] - a[0], b[1] - a[1]))
  }
  return { pts, cum, len: cum[cum.length - 1] ?? 0 }
}

export function findPath(nav: Nav, from: Vec2, to: Vec2): Path {
  const raw = astar(nav, from[0], from[1], to[0], to[1])
  return makePath(chaikin(nav, stringPull(nav, raw), 3))
}

export function pathAt(path: Path, d: number): Vec2 {
  const { pts, cum } = path
  if (pts.length === 1) return pts[0] as Vec2
  const dd = clamp(d, 0, path.len)
  let i = 1
  while (i < cum.length - 1 && (cum[i] as number) < dd) i++
  const c0 = cum[i - 1] as number
  const seg = (cum[i] as number) - c0 || 1
  const t = (dd - c0) / seg
  const a = pts[i - 1] as Vec2
  const b = pts[i] as Vec2
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t)]
}

export interface Profile {
  /** Duration in seconds. */
  T: number
  /** Distance covered after tau seconds. */
  dist(tau: number): number
  /** Speed after tau seconds. */
  speed(tau: number): number
}

/**
 * Trapezoidal speed profile over `len` tiles starting at speed v0: accelerate to the cruise speed, cruise,
 * decelerate to a stop. Short walks become triangles. A non-zero v0 lets a re-routed walk carry on smoothly.
 */
export function walkProfile(len: number, v0 = 0, vmax = WALK_V): Profile {
  const a = vmax / WALK_ACC_T
  const L = Math.max(0, len)
  const s0 = clamp(v0, 0, vmax)
  if (L < 1e-6) return { T: 0, dist: () => 0, speed: () => 0 }
  // distance needed to stop from s0
  const stop = (s0 * s0) / (2 * a)
  if (stop >= L) {
    // Even braking at once overshoots: brake harder, uniformly.
    const dec = (s0 * s0) / (2 * L)
    const T = s0 / dec
    return {
      T,
      dist: (tau) => {
        const t = clamp(tau, 0, T)
        return s0 * t - 0.5 * dec * t * t
      },
      speed: (tau) => Math.max(0, s0 - dec * clamp(tau, 0, T)),
    }
  }
  let vp = vmax
  let ta = (vmax - s0) / a
  let da = ((s0 + vmax) / 2) * ta
  let td = vmax / a
  let dd = (vmax * td) / 2
  if (da + dd > L) {
    vp = Math.sqrt((2 * a * L + s0 * s0) / 2)
    ta = (vp - s0) / a
    da = ((s0 + vp) / 2) * ta
    td = vp / a
    dd = (vp * td) / 2
  }
  const tc = (L - da - dd) / vp
  const T = ta + tc + td
  return {
    T,
    dist: (tau) => {
      const t = clamp(tau, 0, T)
      if (t < ta) return s0 * t + 0.5 * a * t * t
      if (t < ta + tc) return da + vp * (t - ta)
      const u = T - t
      return L - 0.5 * a * u * u
    },
    speed: (tau) => {
      const t = clamp(tau, 0, T)
      if (t < ta) return s0 + a * t
      if (t < ta + tc) return vp
      return a * (T - t)
    },
  }
}
