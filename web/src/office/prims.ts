// Colour helpers and the clay drawing primitives: soft boxes, cylinders, balls, floor blobs and light pools.

import { HX, HY, P, type Pt, ZH } from './iso'
import { clamp, lerp, TAU } from './math'
import { C } from './theme'

type Ctx = CanvasRenderingContext2D

// ---------------------------------------------------------------- colour
const rgbCache = new Map<string, [number, number, number]>()
const mixCache = new Map<string, string>()

export function rgbOf(hex: string): [number, number, number] {
  let c = rgbCache.get(hex)
  if (c) return c
  let h = hex.slice(1)
  if (h.length === 3) h = h.replace(/./g, (m) => m + m)
  const n = Number.parseInt(h, 16)
  c = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  rgbCache.set(hex, c)
  return c
}

export function rgba(hex: string, a: number): string {
  const c = rgbOf(hex)
  return `rgba(${c[0]},${c[1]},${c[2]},${(+a).toFixed(3)})`
}

export function mix(h1: string, h2: string, t: number): string {
  const key = `${h1}${h2}${t}`
  let v = mixCache.get(key)
  if (v) return v
  const a = rgbOf(h1)
  const b = rgbOf(h2)
  const r = Math.round(lerp(a[0], b[0], t))
  const g = Math.round(lerp(a[1], b[1], t))
  const bl = Math.round(lerp(a[2], b[2], t))
  v = `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`
  if (mixCache.size > 6000) mixCache.clear()
  mixCache.set(key, v)
  return v
}

export const tint = (hex: string, t: number): string => mix(hex, '#ffffff', t)
export const dark = (hex: string, t: number): string => mix(hex, '#26172a', t)

// ---------------------------------------------------------------- planes
/** Draw (x, y) on the floor plane at height z. */
export function toFloor(ctx: Ctx, z = 0): void {
  ctx.transform(HX, HY, -HX, HY, 0, -z * ZH)
}
/** Draw (u = x, v = down from ztop) on the wall plane y. */
export function toWallY(ctx: Ctx, y: number, ztop: number): void {
  ctx.transform(HX, HY, 0, ZH, -y * HX, y * HY - ztop * ZH)
}
/** Draw (u = y, v = down from ztop) on the wall plane x. */
export function toWallX(ctx: Ctx, x: number, ztop: number): void {
  ctx.transform(-HX, HY, 0, ZH, x * HX, x * HY - ztop * ZH)
}

// ---------------------------------------------------------------- paths
export function pathPoly(ctx: Ctx, pts: readonly Pt[]): void {
  ctx.beginPath()
  const p0 = pts[0]
  if (!p0) return
  ctx.moveTo(p0[0], p0[1])
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i] as Pt
    ctx.lineTo(p[0], p[1])
  }
  ctx.closePath()
}

/** Polygon with rounded corners; the radius is clamped per vertex so short edges never overshoot. */
export function pathRound(ctx: Ctx, pts: readonly Pt[], r: number): void {
  const n = pts.length
  ctx.beginPath()
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n] as Pt
    const p1 = pts[i] as Pt
    const p2 = pts[(i + 1) % n] as Pt
    const ax = p0[0] - p1[0]
    const ay = p0[1] - p1[1]
    const bx = p2[0] - p1[0]
    const by = p2[1] - p1[1]
    const la = Math.hypot(ax, ay) || 1e-6
    const lb = Math.hypot(bx, by) || 1e-6
    const half = Math.acos(clamp((ax * bx + ay * by) / (la * lb), -1, 1)) / 2
    const tn = Math.max(Math.tan(half), 1e-4)
    const rr = Math.max(0, Math.min(r, Math.min(la, lb) * 0.5 * tn))
    if (i === 0) {
      const d = rr / tn
      ctx.moveTo(p1[0] + (ax / la) * d, p1[1] + (ay / la) * d)
    }
    ctx.arcTo(p1[0], p1[1], p2[0], p2[1], rr)
  }
  ctx.closePath()
}

export function rrect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

// ---------------------------------------------------------------- clay primitives
export interface BoxOpts {
  r?: number
  top?: string
  l?: string
  rt?: string
  ao?: number
  noTop?: boolean
  topGrad?: boolean
  rim?: number
}

/**
 * Soft box: rounded silhouette, lit left face (+y), shaded right face (+x), a bevel blend on the front edge,
 * ambient occlusion toward the floor and a rim light along the top.
 */
export function clayBox(
  ctx: Ctx,
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  h: number,
  col: string,
  o: BoxOpts = {},
): void {
  const r = o.r ?? 3.5
  const top = o.top ?? tint(col, 0.16)
  const lf = o.l ?? col
  const rt = o.rt ?? dark(col, 0.17)
  const T0 = P(x, y, z + h)
  const T1 = P(x + w, y, z + h)
  const T2 = P(x + w, y + d, z + h)
  const T3 = P(x, y + d, z + h)
  if (h > 0.001) {
    const B1 = P(x + w, y, z)
    const B2 = P(x + w, y + d, z)
    const B3 = P(x, y + d, z)
    pathRound(ctx, [T0, T1, B1, B2, B3, T3], r)
    const x0 = B3[0]
    const x1 = B1[0]
    const span = Math.max(1, x1 - x0)
    const k = (B2[0] - x0) / span
    const s = Math.min(0.2, (r * 1.7 + 1) / span)
    const g = ctx.createLinearGradient(x0, 0, x1, 0)
    g.addColorStop(0, lf)
    g.addColorStop(clamp(k - s, 0, 1), lf)
    g.addColorStop(clamp(k + s * 0.55, 0, 1), rt)
    g.addColorStop(1, rt)
    ctx.fillStyle = g
    ctx.fill()
    const ao = o.ao ?? 1
    if (ao > 0 && h * ZH > 5) {
      const gv = ctx.createLinearGradient(0, B2[1] - Math.min(h * ZH, 26), 0, B2[1])
      gv.addColorStop(0, 'rgba(38,22,30,0)')
      gv.addColorStop(1, `rgba(38,22,30,${(0.16 * ao).toFixed(3)})`)
      ctx.fillStyle = gv
      ctx.fill()
    }
  }
  if (o.noTop) return
  pathRound(ctx, [T0, T1, T2, T3], r)
  if (o.topGrad !== false && w + d > 0.6) {
    const g2 = ctx.createLinearGradient(T0[0], T0[1], T2[0], T2[1])
    g2.addColorStop(0, tint(top, 0.1))
    g2.addColorStop(1, top)
    ctx.fillStyle = g2
  } else ctx.fillStyle = top
  ctx.fill()
  const rim = o.rim ?? C.rim
  if (rim > 0) {
    ctx.beginPath()
    ctx.moveTo(lerp(T3[0], T0[0], 0.15), lerp(T3[1], T0[1], 0.15))
    ctx.lineTo(T3[0] + 1.5, T3[1] + 0.5)
    ctx.lineTo(T2[0], T2[1] - 0.6)
    ctx.lineTo(T1[0] - 1.5, T1[1] + 0.5)
    ctx.strokeStyle = `rgba(255,255,255,${rim})`
    ctx.lineWidth = 1
    ctx.lineJoin = 'round'
    ctx.stroke()
  }
}

export interface CylOpts {
  top?: string
  l?: string
  rt?: string
  noTop?: boolean
}

/** Upright cylinder (pots, stools, mugs, chair posts). */
export function clayCyl(
  ctx: Ctx,
  x: number,
  y: number,
  z: number,
  r: number,
  h: number,
  col: string,
  o: CylOpts = {},
): void {
  const p = P(x, y, z + h)
  const cx = p[0]
  const ty = p[1]
  const by = ty + h * ZH
  const rx = r * Math.SQRT2 * HX
  const ry = r * Math.SQRT2 * HY
  if (h > 0.001) {
    ctx.beginPath()
    ctx.moveTo(cx - rx, ty)
    ctx.lineTo(cx - rx, by)
    ctx.ellipse(cx, by, rx, ry, 0, Math.PI, 0, true)
    ctx.lineTo(cx + rx, ty)
    ctx.closePath()
    const g = ctx.createLinearGradient(cx - rx, 0, cx + rx, 0)
    g.addColorStop(0, o.l ?? col)
    g.addColorStop(0.32, tint(col, 0.12))
    g.addColorStop(1, o.rt ?? dark(col, 0.24))
    ctx.fillStyle = g
    ctx.fill()
  }
  if (o.noTop) return
  ctx.beginPath()
  ctx.ellipse(cx, ty, rx, ry, 0, 0, TAU)
  ctx.fillStyle = o.top ?? tint(col, 0.15)
  ctx.fill()
}

/** Clay sphere-ish blob in screen space (heads, foliage, pompoms). */
export function clayBall(
  ctx: Ctx,
  cx: number,
  cy: number,
  r: number,
  col: string,
  o: { hi?: number; lo?: number } = {},
): void {
  const g = ctx.createRadialGradient(cx - r * 0.38, cy - r * 0.42, r * 0.1, cx, cy, r * 1.05)
  g.addColorStop(0, tint(col, o.hi ?? 0.28))
  g.addColorStop(0.55, col)
  g.addColorStop(1, dark(col, o.lo ?? 0.2))
  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, TAU)
  ctx.fillStyle = g
  ctx.fill()
}

/** Soft elliptical shadow on a floor plane (world units). */
export function floorBlob(
  ctx: Ctx,
  x: number,
  y: number,
  rx: number,
  ry: number,
  alpha: number,
  col?: string,
  z = 0,
): void {
  ctx.save()
  toFloor(ctx, z)
  ctx.translate(x, y)
  ctx.scale(rx, ry)
  const c = col ?? C.shadow
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  g.addColorStop(0, rgba(c, alpha))
  g.addColorStop(0.5, rgba(c, alpha * 0.6))
  g.addColorStop(1, rgba(c, 0))
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.arc(0, 0, 1, 0, TAU)
  ctx.fill()
  ctx.restore()
}

/** Additive light pool on a floor plane. */
export function floorLight(
  ctx: Ctx,
  x: number,
  y: number,
  rx: number,
  ry: number,
  col: string,
  alpha: number,
  z = 0,
): void {
  if (alpha <= 0.002) return
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  toFloor(ctx, z)
  ctx.translate(x, y)
  ctx.scale(rx, ry)
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  g.addColorStop(0, rgba(col, alpha))
  g.addColorStop(0.45, rgba(col, alpha * 0.45))
  g.addColorStop(1, rgba(col, 0))
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.arc(0, 0, 1, 0, TAU)
  ctx.fill()
  ctx.restore()
}

/** Screen-space additive glow. */
export function glowAt(ctx: Ctx, x: number, y: number, r: number, col: string, alpha: number): void {
  if (alpha <= 0.002) return
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  const g = ctx.createRadialGradient(x, y, 0, x, y, r)
  g.addColorStop(0, rgba(col, alpha))
  g.addColorStop(0.4, rgba(col, alpha * 0.4))
  g.addColorStop(1, rgba(col, 0))
  ctx.fillStyle = g
  ctx.fillRect(x - r, y - r, r * 2, r * 2)
  ctx.restore()
}

// ---------------------------------------------------------------- text
export const FONT =
  'ui-rounded, "SF Pro Rounded", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
export const MONO = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'

const twCache = new Map<string, number>()
export function textW(ctx: Ctx, font: string, s: string): number {
  const k = `${font}|${s}`
  let w = twCache.get(k)
  if (w === undefined) {
    ctx.font = font
    w = ctx.measureText(s).width
    if (twCache.size > 4000) twCache.clear()
    twCache.set(k, w)
  }
  return w
}

/** Cuts text to fit maxW, ending with an ellipsis. */
export function ellipsize(ctx: Ctx, font: string, s: string, maxW: number): string {
  if (textW(ctx, font, s) <= maxW) return s
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (textW(ctx, font, `${s.slice(0, mid)}…`) <= maxW) lo = mid
    else hi = mid - 1
  }
  return `${s.slice(0, lo).trimEnd()}…`
}

/** Word wrap to at most maxLines lines; the last line is ellipsized when text remains. */
export function wrapText(ctx: Ctx, font: string, text: string, maxW: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  const lines: string[] = []
  let cur = ''
  let i = 0
  while (i < words.length) {
    const w = words[i] as string
    const next = cur ? `${cur} ${w}` : w
    if (cur && textW(ctx, font, next) > maxW) {
      lines.push(cur)
      cur = ''
      if (lines.length === maxLines) break
      continue
    }
    cur = next
    i++
  }
  if (cur && lines.length < maxLines) lines.push(cur)
  const leftover = i < words.length
  const out = lines.map((l) => (textW(ctx, font, l) > maxW ? ellipsize(ctx, font, l, maxW) : l))
  if (leftover && out.length) {
    const last = out[out.length - 1] as string
    out[out.length - 1] = ellipsize(ctx, font, `${last} ${words.slice(i).join(' ')}`, maxW)
  }
  return out
}
