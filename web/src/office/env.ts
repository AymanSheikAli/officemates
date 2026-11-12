// Environment: the static layer (slab, floor, mats, walls, windows, door frame, signs, AO) rendered once per
// theme, layout and zoom into an offscreen canvas, plus the per-frame parts on top of it (monitor light
// pools, approval rings, meeting room screens and lights, the sliding door).

import type { Frame } from './frame'
import { P, type Pt, SLAB, WALL_H, WALL_T } from './iso'
import type { Layout, Pod, Room, WindowSpec } from './layout'
import { easeBack, lerp, prng, smooth, TAU, wave } from './math'
import {
  clayBox,
  dark,
  ellipsize,
  FONT,
  floorBlob,
  floorLight,
  glowAt,
  MONO,
  mix,
  pathPoly,
  pathRound,
  rgba,
  rrect,
  textW,
  toFloor,
  toWallY,
} from './prims'
import { C } from './theme'

type Ctx = CanvasRenderingContext2D

export interface Bounds {
  x0: number
  y0: number
  x1: number
  y1: number
}

export function sceneBounds(L: Layout): Bounds {
  const pts = [
    P(-WALL_T, -WALL_T, WALL_H + 0.12),
    P(L.W, -WALL_T, WALL_H + 0.12),
    P(-WALL_T, L.D, WALL_H + 0.12),
    P(L.W, L.D, -SLAB),
    P(-WALL_T, L.D, -SLAB),
    P(L.W, -WALL_T, -SLAB),
  ]
  let x0 = Number.POSITIVE_INFINITY
  let y0 = Number.POSITIVE_INFINITY
  let x1 = Number.NEGATIVE_INFINITY
  let y1 = Number.NEGATIVE_INFINITY
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x)
    y0 = Math.min(y0, y)
    x1 = Math.max(x1, x)
    y1 = Math.max(y1, y)
  }
  return { x0: x0 - 30, y0: y0 - 24, x1: x1 + 46, y1: y1 + 44 }
}

const wallPt = (wall: 'x' | 'y', u: number, z: number): Pt => (wall === 'y' ? P(u, 0, z) : P(0, u, z))

function stitch(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, col: string): void {
  ctx.save()
  ctx.setLineDash([0.07, 0.07])
  ctx.lineWidth = 0.025
  ctx.strokeStyle = col
  rrect(ctx, x, y, w, h, r)
  ctx.stroke()
  ctx.restore()
}

// ---------------------------------------------------------------- static layer
export function drawStatic(ctx: Ctx, L: Layout): void {
  const W = L.W
  const D = L.D
  // diorama ground shadow
  ctx.save()
  toFloor(ctx, -SLAB)
  for (let i = 0; i < 16; i++) {
    const p = 0.15 + i * 0.13
    ctx.fillStyle = rgba(C.shadow, C.night ? 0.034 : 0.022)
    rrect(ctx, -WALL_T - p + 0.55, -WALL_T - p + 0.55, W + WALL_T + p * 2, D + WALL_T + p * 2, 0.6 + p)
    ctx.fill()
  }
  ctx.restore()
  // slab + floor base
  clayBox(ctx, -WALL_T, -WALL_T, -SLAB, W + WALL_T, D + WALL_T, SLAB, C.slabL, {
    l: C.slabL,
    rt: C.slabR,
    top: C.floorA,
    r: 9,
    ao: 0.5,
    rim: C.night ? 0.18 : 0.75,
    topGrad: false,
  })
  ctx.save()
  toFloor(ctx, 0)
  for (let i = 0; i < W / 2; i++) {
    for (let j = 0; j < D / 2; j++) {
      const x = i * 2
      const y = j * 2
      const w = Math.min(2, W - x)
      const d = Math.min(2, D - y)
      ctx.fillStyle = (i + j) % 2 ? C.floorB : C.floorA
      rrect(ctx, x + 0.03, y + 0.03, w - 0.06, d - 0.06, 0.16)
      ctx.fill()
    }
  }
  const lg = ctx.createLinearGradient(0, 0, W * 0.6, D * 0.9)
  lg.addColorStop(0, C.night ? 'rgba(120,110,170,0.10)' : 'rgba(255,253,246,0.34)')
  lg.addColorStop(1, C.night ? 'rgba(10,8,20,0.18)' : 'rgba(120,80,40,0.05)')
  ctx.fillStyle = lg
  ctx.fillRect(0, 0, W, D)
  // meeting carpets
  for (const r of L.rooms) {
    ctx.fillStyle = C.meetFloor
    rrect(ctx, r.x0 + 0.06, 0.06, r.x1 - r.x0 - 0.12, r.y1 - 0.12, 0.25)
    ctx.fill()
    stitch(
      ctx,
      r.x0 + 0.22,
      0.22,
      r.x1 - r.x0 - 0.44,
      r.y1 - 0.44,
      0.2,
      C.night ? 'rgba(255,255,255,0.08)' : 'rgba(110,130,100,0.25)',
    )
  }
  // pod mats
  for (const p of L.pods) {
    const [x0, x1, y0, y1] = p.zone
    ctx.fillStyle = mix(C.floorA, p.hue, C.night ? 0.16 : 0.2)
    rrect(ctx, x0, y0, x1 - x0, y1 - y0, 0.45)
    ctx.fill()
    stitch(
      ctx,
      x0 + 0.14,
      y0 + 0.14,
      x1 - x0 - 0.28,
      y1 - y0 - 0.28,
      0.35,
      rgba(dark(p.hue, 0.2), C.night ? 0.35 : 0.45),
    )
  }
  // nook rugs in otherwise empty grid cells
  for (const r of L.rugs) {
    ctx.save()
    ctx.translate(r.cx, r.cy)
    ctx.scale(r.rx, r.ry)
    const tones = [
      [C.rug, C.rugD],
      [mix(C.floorA, C.sage, 0.35), mix(C.floorA, C.sage, 0.5)],
    ][r.tone % 2] as [string, string]
    for (let k = 0; k < 3; k++) {
      ctx.beginPath()
      ctx.arc(0, 0, 1 - k * 0.26, 0, TAU)
      ctx.fillStyle = k % 2 ? tones[1] : tones[0]
      ctx.fill()
    }
    ctx.setLineDash([0.03, 0.035])
    ctx.lineWidth = 0.02
    ctx.strokeStyle = 'rgba(255,255,255,0.5)'
    ctx.beginPath()
    ctx.arc(0, 0, 0.92, 0, TAU)
    ctx.stroke()
    ctx.restore()
  }
  // lounge rug
  ctx.save()
  ctx.translate(3.25, 3.25)
  ctx.scale(2.3, 1.85)
  for (let k = 0; k < 4; k++) {
    ctx.beginPath()
    ctx.arc(0, 0, 1 - k * 0.22, 0, TAU)
    ctx.fillStyle = k % 2 ? C.rugD : C.rug
    ctx.fill()
  }
  ctx.setLineDash([0.03, 0.035])
  ctx.lineWidth = 0.018
  ctx.strokeStyle = 'rgba(255,255,255,0.55)'
  ctx.beginPath()
  ctx.arc(0, 0, 0.93, 0, TAU)
  ctx.stroke()
  ctx.restore()
  // entrance mat + runner
  const dr = L.door
  ctx.fillStyle = C.night ? '#5b4a46' : '#cf9f7c'
  rrect(ctx, 0.08, dr.a0 - 0.05, 1.05, dr.a1 - dr.a0 + 0.1, 0.2)
  ctx.fill()
  stitch(ctx, 0.18, dr.a0 + 0.06, 0.85, dr.a1 - dr.a0 - 0.12, 0.12, 'rgba(255,255,255,0.35)')
  ctx.fillStyle = rgba(C.terra, C.night ? 0.25 : 0.22)
  rrect(ctx, 1.25, dr.a0 + 0.35, 1.5, 0.9, 0.3)
  ctx.fill()
  // light through the left-wall windows
  for (const w of L.windows) {
    if (w.wall !== 'x') continue
    ctx.beginPath()
    ctx.moveTo(0.15, w.a0 + 0.45)
    ctx.lineTo(2.6, w.a0 + 1.35)
    ctx.lineTo(2.6, w.a1 + 1.0)
    ctx.lineTo(0.15, w.a1 + 0.1)
    ctx.closePath()
    const sg = ctx.createLinearGradient(0, 0, 2.6, 0)
    sg.addColorStop(0, C.night ? 'rgba(150,170,255,0.10)' : 'rgba(255,246,222,0.55)')
    sg.addColorStop(1, 'rgba(255,246,222,0)')
    ctx.fillStyle = sg
    ctx.fill()
  }
  // grout
  ctx.strokeStyle = C.grout
  ctx.lineWidth = 0.025
  ctx.beginPath()
  for (let x = 2; x < W; x += 2) {
    ctx.moveTo(x, 0)
    ctx.lineTo(x, D)
  }
  for (let y = 2; y < D; y += 2) {
    ctx.moveTo(0, y)
    ctx.lineTo(W, y)
  }
  ctx.globalAlpha = 0.6
  ctx.stroke()
  ctx.globalAlpha = 1
  ctx.restore()
  for (const p of L.pods) drawFloorSign(ctx, p)
  // wall-floor contact shadow
  ctx.save()
  toFloor(ctx, 0)
  let g = ctx.createLinearGradient(0, 0, 0, 0.7)
  g.addColorStop(0, rgba(C.shadow, C.aoA * 0.9))
  g.addColorStop(1, rgba(C.shadow, 0))
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, 0.7)
  g = ctx.createLinearGradient(0, 0, 0.7, 0)
  g.addColorStop(0, rgba(C.shadow, C.aoA * 0.9))
  g.addColorStop(1, rgba(C.shadow, 0))
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 0.7, D)
  ctx.restore()
  for (const f of L.furniture) {
    const a = f.ao
    if (!a) continue
    floorBlob(ctx, a[0], a[1], a[2], a[3], C.aoA * a[4])
    floorBlob(ctx, a[0] + 0.08, a[1] + 0.08, a[2] * 0.75, a[3] * 0.75, C.aoA * a[4] * 0.8)
  }
  // constant night lights (lamp and pod pools)
  if (C.night) {
    floorLight(ctx, 1.2, 5.1, 2.6, 2.2, C.lamp, 0.26)
    floorLight(ctx, 3.2, 3.3, 2.6, 2.2, C.lamp, 0.12)
    for (const p of L.pods) {
      const [x0, x1, y0, y1] = p.zone
      floorLight(ctx, (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) * 0.62, (y1 - y0) * 0.62, C.lamp, 0.15)
    }
  }
  drawWalls(ctx, L)
}

/** Text drawn on the floor next to each pod: machine icon, name and (dynamically) an online dot. */
export function signMetrics(ctx: Ctx, p: Pod): { tw: number; name: string } {
  const font = `700 15px ${FONT}`
  const name = ellipsize(ctx, font, p.name, 40 * (p.zone[1] - p.zone[0]) - 90)
  return { tw: textW(ctx, font, name), name }
}

function drawFloorSign(ctx: Ctx, p: Pod): void {
  const [lx, ly] = p.label
  ctx.save()
  toFloor(ctx, 0)
  ctx.translate(lx, ly)
  ctx.scale(1 / 40, 1 / 40)
  const font = `700 15px ${FONT}`
  const { tw, name } = signMetrics(ctx, p)
  const w = tw + 52
  const h = 22
  ctx.fillStyle = C.night ? 'rgba(20,16,32,0.32)' : 'rgba(255,252,246,0.75)'
  rrect(ctx, -6, -h + 5, w, h, 11)
  ctx.fill()
  ctx.strokeStyle = rgba(dark(p.hue, 0.15), C.night ? 0.45 : 0.4)
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.save()
  ctx.translate(9, -6)
  ctx.fillStyle = dark(p.hue, C.night ? 0 : 0.12)
  ctx.strokeStyle = ctx.fillStyle
  ctx.lineWidth = 1.6
  if (p.icon === 'laptop') {
    rrect(ctx, -6, -5, 12, 8, 1.5)
    ctx.stroke()
    ctx.fillRect(-8, 4, 16, 2)
  } else if (p.icon === 'cloud') {
    ctx.beginPath()
    ctx.arc(-3, 1, 3.6, Math.PI * 0.5, Math.PI * 1.5)
    ctx.arc(1, -2, 4.2, Math.PI, Math.PI * 1.95)
    ctx.arc(4.6, 1.2, 3.2, Math.PI * 1.5, Math.PI * 0.5)
    ctx.closePath()
    ctx.stroke()
  } else {
    rrect(ctx, -6, -6, 12, 5, 1.5)
    ctx.stroke()
    rrect(ctx, -6, 1, 12, 5, 1.5)
    ctx.stroke()
    ctx.fillRect(-3.5, -4.2, 2, 1.6)
    ctx.fillRect(-3.5, 2.8, 2, 1.6)
  }
  ctx.restore()
  ctx.font = font
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'left'
  ctx.fillStyle = C.night ? '#efe6dc' : '#4a3a30'
  ctx.fillText(name, 20, -1)
  ctx.restore()
}

/** The machine's online dot on its floor sign (green online, grey offline). */
export function drawSignDot(ctx: Ctx, p: Pod, online: boolean, t: number): void {
  const [lx, ly] = p.label
  ctx.save()
  toFloor(ctx, 0)
  ctx.translate(lx, ly)
  ctx.scale(1 / 40, 1 / 40)
  const { tw } = signMetrics(ctx, p)
  const x = 20 + tw + 12
  ctx.beginPath()
  ctx.arc(x, -6, 3.2, 0, TAU)
  ctx.fillStyle = online ? (C.night ? '#8fe0a5' : '#5aa86e') : C.night ? '#6f6884' : '#b9a894'
  ctx.fill()
  if (online) {
    const k = (t * 0.7) % 1
    ctx.strokeStyle = rgba(C.night ? '#8fe0a5' : '#5aa86e', 0.5 * (1 - k))
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.arc(x, -6, 3.2 + k * 5, 0, TAU)
    ctx.stroke()
  }
  ctx.restore()
}

function drawWalls(ctx: Ctx, L: Layout): void {
  const H = WALL_H
  const T = WALL_T
  const W = L.W
  const D = L.D
  const back: Pt[] = [P(0, 0, 0), P(W, 0, 0), P(W, 0, H), P(0, 0, H)]
  const left: Pt[] = [P(0, 0, 0), P(0, D, 0), P(0, D, H), P(0, 0, H)]
  pathPoly(ctx, back)
  ctx.fillStyle = C.wallA
  ctx.fill()
  pathPoly(ctx, left)
  ctx.fillStyle = C.wallB
  ctx.fill()
  for (const [poly, axis] of [
    [back, 'y'],
    [left, 'x'],
  ] as const) {
    ctx.save()
    pathPoly(ctx, poly)
    ctx.clip()
    const c0 = P(0, 0, 0)
    const far = axis === 'y' ? P(2.2, 0, 0) : P(0, 2.2, 0)
    const g = ctx.createLinearGradient(c0[0], 0, far[0], 0)
    g.addColorStop(0, rgba(C.shadow, C.aoA * 0.55))
    g.addColorStop(1, rgba(C.shadow, 0))
    ctx.fillStyle = g
    ctx.fillRect(-4000, -4000, 8000, 8000)
    ctx.restore()
  }
  for (const wall of ['y', 'x'] as const) {
    const len = wall === 'y' ? W : D
    pathPoly(ctx, [wallPt(wall, 0, 0), wallPt(wall, len, 0), wallPt(wall, len, 0.13), wallPt(wall, 0, 0.13)])
    ctx.fillStyle = wall === 'y' ? C.base : dark(C.base, 0.08)
    ctx.fill()
  }
  for (const [i, w] of L.windows.entries()) drawWindow(ctx, w, i)
  drawDoorFrame(ctx, L)
  drawClock(ctx, L.clock.x, L.clock.z)
  for (const s of L.stringLights) drawStringLights(ctx, s.wall, s.a0, s.a1)
  pathRound(ctx, [P(-T, -T, H), P(W, -T, H), P(W, 0, H), P(0, 0, H)], 2)
  ctx.fillStyle = C.wallCap
  ctx.fill()
  pathRound(ctx, [P(-T, -T, H), P(0, 0, H), P(0, D, H), P(-T, D, H)], 2)
  ctx.fillStyle = C.wallCap
  ctx.fill()
  ctx.strokeStyle = C.night ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.8)'
  ctx.lineWidth = 1
  ctx.beginPath()
  const a = P(0, D, H)
  const b = P(0, 0, H)
  const c = P(W, 0, H)
  ctx.moveTo(a[0], a[1])
  ctx.lineTo(b[0], b[1])
  ctx.lineTo(c[0], c[1])
  ctx.stroke()
  pathPoly(ctx, [P(W, -T, 0), P(W, 0, 0), P(W, 0, H), P(W, -T, H)])
  ctx.fillStyle = dark(C.wallEnd, 0.1)
  ctx.fill()
  pathPoly(ctx, [P(-T, D, 0), P(0, D, 0), P(0, D, H), P(-T, D, H)])
  ctx.fillStyle = C.wallEnd
  ctx.fill()
}

function drawWindow(ctx: Ctx, w: WindowSpec, seed: number): void {
  const rnd = prng(seed * 977 + 13)
  const { wall, a0, a1, z0, z1 } = w
  const outer: Pt[] = [
    wallPt(wall, a0 - 0.1, z0 - 0.1),
    wallPt(wall, a1 + 0.1, z0 - 0.1),
    wallPt(wall, a1 + 0.1, z1 + 0.1),
    wallPt(wall, a0 - 0.1, z1 + 0.1),
  ]
  pathRound(ctx, outer, 3)
  ctx.fillStyle = C.night ? '#4a4363' : '#fbf5ec'
  ctx.fill()
  const inner: Pt[] = [wallPt(wall, a0, z0), wallPt(wall, a1, z0), wallPt(wall, a1, z1), wallPt(wall, a0, z1)]
  ctx.save()
  pathPoly(ctx, inner)
  ctx.clip()
  const i0 = inner[0] as Pt
  const i1 = inner[1] as Pt
  const i2 = inner[2] as Pt
  const i3 = inner[3] as Pt
  const top = Math.min(i2[1], i3[1])
  const bot = Math.max(i0[1], i1[1])
  const xs = Math.min(i0[0], i1[0])
  const xe = Math.max(i0[0], i1[0])
  let g = ctx.createLinearGradient(0, top, 0, bot)
  g.addColorStop(0, C.skyTop)
  g.addColorStop(1, C.skyBot)
  ctx.fillStyle = g
  ctx.fillRect(xs - 5, top - 5, xe - xs + 10, bot - top + 10)
  if (C.night) {
    for (let i = 0; i < 14; i++) {
      ctx.fillStyle = `rgba(255,255,255,${(0.35 + rnd() * 0.5).toFixed(2)})`
      ctx.fillRect(lerp(xs, xe, rnd()), lerp(top, bot, rnd() * 0.55), 1.2, 1.2)
    }
  } else {
    for (let i = 0; i < 2; i++) {
      const cx = lerp(xs, xe, 0.2 + rnd() * 0.6)
      const cy = lerp(top, bot, 0.18 + rnd() * 0.2)
      ctx.fillStyle = C.cloud
      ctx.beginPath()
      ctx.ellipse(cx, cy, 14, 4.5, 0, 0, TAU)
      ctx.ellipse(cx + 8, cy - 3, 8, 4.5, 0, 0, TAU)
      ctx.fill()
    }
  }
  if (seed === 1) {
    const mx = lerp(xs, xe, 0.72)
    const my = lerp(top, bot, 0.25)
    if (C.night) {
      ctx.fillStyle = '#fff3d6'
      ctx.beginPath()
      ctx.arc(mx, my, 6, 0, TAU)
      ctx.fill()
      ctx.fillStyle = C.skyTop
      ctx.beginPath()
      ctx.arc(mx + 2.6, my - 1.6, 5.2, 0, TAU)
      ctx.fill()
    } else {
      glowAt(ctx, mx, my, 22, '#fff1c9', 0.55)
      ctx.fillStyle = '#fff4d8'
      ctx.beginPath()
      ctx.arc(mx, my, 5.5, 0, TAU)
      ctx.fill()
    }
  }
  for (const layer of [0, 1]) {
    let u = a0 - 0.2
    while (u < a1 + 0.2) {
      const bw = 0.35 + rnd() * 0.55
      const hz = (layer ? 0.18 : 0.32) + rnd() * (layer ? 0.42 : 0.55)
      const pA = wallPt(wall, u, z0)
      const pB = wallPt(wall, u + bw, z0)
      const mid = wallPt(wall, u + bw / 2, z0 + hz)
      const x0 = Math.min(pA[0], pB[0])
      const x1 = Math.max(pA[0], pB[0])
      const y0 = mid[1]
      const col = layer ? (rnd() > 0.5 ? C.bldB : C.bldC) : C.bldA
      ctx.fillStyle = col
      rrect(ctx, x0, y0, x1 - x0 - 0.8, 120, 1.5)
      ctx.fill()
      const nx = Math.max(1, Math.floor((x1 - x0) / 5))
      for (let i = 0; i < nx; i++) {
        for (let j = 0; j < 6; j++) {
          if (rnd() > (C.night ? 0.42 : 0.3)) continue
          const wx = x0 + 2 + i * ((x1 - x0 - 3) / nx)
          const wy = y0 + 3 + j * 4.2
          ctx.fillStyle = C.night
            ? rnd() > 0.25
              ? 'rgba(255,212,138,0.9)'
              : 'rgba(190,225,255,0.85)'
            : 'rgba(255,255,255,0.45)'
          ctx.fillRect(wx, wy, 1.6, 2)
        }
      }
      u += bw + rnd() * 0.06
    }
  }
  g = ctx.createLinearGradient(xs, top, xe, bot)
  g.addColorStop(0, 'rgba(255,255,255,0.0)')
  g.addColorStop(0.45, `rgba(255,255,255,${C.night ? 0.05 : 0.16})`)
  g.addColorStop(0.55, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.fillRect(xs - 5, top - 5, xe - xs + 10, bot - top + 10)
  ctx.restore()
  const mm = (a0 + a1) / 2
  ctx.strokeStyle = C.night ? '#4a4363' : '#fbf5ec'
  ctx.lineWidth = 2.4
  ctx.lineCap = 'round'
  let p = wallPt(wall, mm, z0)
  let q = wallPt(wall, mm, z1)
  ctx.beginPath()
  ctx.moveTo(p[0], p[1])
  ctx.lineTo(q[0], q[1])
  ctx.stroke()
  p = wallPt(wall, a0, (z0 + z1) / 2 + 0.05)
  q = wallPt(wall, a1, (z0 + z1) / 2 + 0.05)
  ctx.lineWidth = 1.6
  ctx.beginPath()
  ctx.moveTo(p[0], p[1])
  ctx.lineTo(q[0], q[1])
  ctx.stroke()
  ctx.lineWidth = 1
  ctx.strokeStyle = 'rgba(40,25,30,0.18)'
  pathPoly(ctx, inner)
  ctx.stroke()
  const sillZ = z0 - 0.1
  const L = a1 - a0
  if (wall === 'y')
    clayBox(ctx, a0 - 0.18, 0, sillZ - 0.06, L + 0.36, 0.16, 0.06, C.night ? '#4f4868' : '#f6eee2', {
      r: 1.5,
      ao: 0,
    })
  else
    clayBox(ctx, 0, a0 - 0.18, sillZ - 0.06, 0.16, L + 0.36, 0.06, C.night ? '#4f4868' : '#f6eee2', {
      r: 1.5,
      ao: 0,
    })
}

/** Door frame and the warm hallway seen through the doorway (the sliding slab is drawn per frame). */
function drawDoorFrame(ctx: Ctx, L: Layout): void {
  const { a0, a1, z1 } = L.door
  const fr: Pt[] = [
    P(0, a0 - 0.1, 0),
    P(0, a1 + 0.1, 0),
    P(0, a1 + 0.1, z1 + 0.12),
    P(0, a0 - 0.1, z1 + 0.12),
  ]
  pathRound(ctx, fr, 2)
  ctx.fillStyle = C.night ? '#5a4f62' : '#e6d3b8'
  ctx.fill()
  const hole: Pt[] = [P(0, a0, 0), P(0, a1, 0), P(0, a1, z1), P(0, a0, z1)]
  pathPoly(ctx, hole)
  const h0 = hole[0] as Pt
  const h3 = hole[3] as Pt
  const g = ctx.createLinearGradient(0, h3[1], 0, h0[1])
  g.addColorStop(0, C.night ? '#2a2236' : '#b99f80')
  g.addColorStop(1, C.night ? '#5a4632' : '#e8cfa4')
  ctx.fillStyle = g
  ctx.fill()
  // hallway floor strip and a lamp glow beyond the door
  const fl: Pt[] = [P(0, a0, 0), P(0, a1, 0), P(0, a1, 0.28), P(0, a0, 0.28)]
  pathPoly(ctx, fl)
  ctx.fillStyle = C.night ? 'rgba(255,200,120,0.25)' : 'rgba(255,240,210,0.6)'
  ctx.fill()
  const lp = P(0, (a0 + a1) / 2, z1 + 0.32)
  ctx.fillStyle = C.night ? '#ffd58a' : '#f2e2c2'
  ctx.beginPath()
  ctx.ellipse(lp[0], lp[1], 6, 3.4, 0, 0, TAU)
  ctx.fill()
  if (C.night) glowAt(ctx, lp[0], lp[1] + 6, 34, '#ffcf87', 0.28)
}

function drawStringLights(ctx: Ctx, wall: 'x' | 'y', a0: number, a1: number): void {
  if (a1 - a0 < 1) return
  const n = Math.round((a1 - a0) / 0.62)
  const zTop = WALL_H - 0.12
  const sag = 0.16
  const pts: Pt[] = []
  for (let i = 0; i <= n * 4; i++) {
    const u = i / (n * 4)
    const seg = (u * n) % 1
    pts.push(wallPt(wall, lerp(a0, a1, u), zTop - Math.sin(seg * Math.PI) * sag))
  }
  ctx.strokeStyle = C.night ? 'rgba(30,24,40,0.7)' : 'rgba(110,85,60,0.45)'
  ctx.lineWidth = 0.9
  ctx.beginPath()
  for (const [i, p] of pts.entries()) {
    if (i) ctx.lineTo(p[0], p[1])
    else ctx.moveTo(p[0], p[1])
  }
  ctx.stroke()
  const cols = ['#ffd27a', '#ffb38a', '#fff0b8']
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / n
    const p = wallPt(wall, lerp(a0, a1, u), zTop - sag - 0.05)
    const c = cols[i % 3] as string
    if (C.night) glowAt(ctx, p[0], p[1], 13, c, 0.42)
    ctx.fillStyle = C.night ? c : mix(c, '#f3e6d4', 0.45)
    ctx.beginPath()
    ctx.ellipse(p[0], p[1], 2.3, 3, 0, 0, TAU)
    ctx.fill()
  }
}

function drawClock(ctx: Ctx, x: number, z: number): void {
  const c = P(x, 0, z)
  ctx.save()
  ctx.translate(c[0], c[1])
  ctx.transform(1, 0.5, 0, 1.12, 0, 0)
  ctx.beginPath()
  ctx.arc(0, 0, 11, 0, TAU)
  ctx.fillStyle = C.night ? '#6c5f7a' : '#d8b48a'
  ctx.fill()
  ctx.beginPath()
  ctx.arc(0, 0, 9, 0, TAU)
  ctx.fillStyle = C.night ? '#e9dfd2' : '#fffaf1'
  ctx.fill()
  ctx.restore()
}

/** Clock hands follow the wall clock time. */
export function drawClockHands(ctx: Ctx, L: Layout, wall: number): void {
  const c = P(L.clock.x, 0, L.clock.z)
  const d = new Date(wall)
  const mins = d.getMinutes() + d.getSeconds() / 60
  const hours = (d.getHours() % 12) + mins / 60
  ctx.save()
  ctx.translate(c[0], c[1])
  ctx.transform(1, 0.5, 0, 1.12, 0, 0)
  ctx.strokeStyle = '#4a3a30'
  ctx.lineCap = 'round'
  const hand = (frac: number, len: number, w: number) => {
    const a = frac * TAU - Math.PI / 2
    ctx.lineWidth = w
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(Math.cos(a) * len, Math.sin(a) * len)
    ctx.stroke()
  }
  hand(hours / 12, 4.6, 1.5)
  hand(mins / 60, 6.6, 1.1)
  ctx.fillStyle = C.terra
  ctx.beginPath()
  ctx.arc(0, 0, 1.4, 0, TAU)
  ctx.fill()
  ctx.restore()
}

// ---------------------------------------------------------------- per frame
/** The door slab slides into the wall when someone passes; returns the visible opening along the wall. */
export function drawDoor(ctx: Ctx, L: Layout, open: number): [number, number] {
  const { a0, a1, z1 } = L.door
  const k = smooth(open)
  const slide = (a1 - a0) * 0.94 * k
  const hole: Pt[] = [P(0, a0, 0), P(0, a1, 0), P(0, a1, z1), P(0, a0, z1)]
  ctx.save()
  pathPoly(ctx, hole)
  ctx.clip()
  const s0 = a0 + slide
  const s1 = a1 + slide
  const slab: Pt[] = [P(0, s0, 0), P(0, s1, 0), P(0, s1, z1), P(0, s0, z1)]
  pathRound(ctx, slab, 2)
  const g = ctx.createLinearGradient((slab[0] as Pt)[0], 0, (slab[1] as Pt)[0], 0)
  g.addColorStop(0, C.sageD)
  g.addColorStop(1, C.sage)
  ctx.fillStyle = g
  ctx.fill()
  const c = P(0, (s0 + s1) / 2, z1 * 0.7)
  ctx.save()
  ctx.translate(c[0], c[1])
  ctx.scale(1, 1.25)
  ctx.beginPath()
  ctx.arc(0, 0, 9, 0, TAU)
  ctx.fillStyle = C.night ? '#2c2f4a' : '#cfe3ea'
  ctx.fill()
  ctx.lineWidth = 2.2
  ctx.strokeStyle = C.night ? '#6e8473' : '#e8efe2'
  ctx.stroke()
  ctx.restore()
  const hnd = P(0, s0 + 0.22, 0.95)
  ctx.fillStyle = C.night ? '#d9c18f' : '#c79a52'
  ctx.beginPath()
  ctx.arc(hnd[0], hnd[1], 2.4, 0, TAU)
  ctx.fill()
  pathRound(ctx, [P(0, s0 + 0.2, 0.18), P(0, s1 - 0.2, 0.18), P(0, s1 - 0.2, 0.55), P(0, s0 + 0.2, 0.55)], 2)
  ctx.strokeStyle = 'rgba(255,255,255,0.22)'
  ctx.lineWidth = 1
  ctx.stroke()
  // shadow at the slab's leading edge while open
  if (k > 0.01) {
    const e: Pt[] = [P(0, s0, 0), P(0, s0 + 0.06, 0), P(0, s0 + 0.06, z1), P(0, s0, z1)]
    pathPoly(ctx, e)
    ctx.fillStyle = 'rgba(30,20,20,0.25)'
    ctx.fill()
  }
  ctx.restore()
  return [a0, a0 + slide]
}

/** Warm light spilling from the open door across the entrance mat. */
export function drawDoorLight(ctx: Ctx, L: Layout, open: number): void {
  if (open < 0.02) return
  const { a0, a1 } = L.door
  floorLight(
    ctx,
    0.9,
    (a0 + a1) / 2,
    1.6,
    1.0,
    C.night ? '#ffcf87' : '#fff2d6',
    (C.night ? 0.3 : 0.25) * smooth(open),
  )
}

export function drawFrameLights(ctx: Ctx, L: Layout, F: Frame): void {
  const lightAmt = C.lightAmt
  // monitor light pools
  for (const f of L.furniture) {
    if (f.kind !== 'monitor') continue
    const mon = F.monitors.get(f.owner)
    if (!mon || mon.state === 'off' || mon.state === 'away') continue
    const pw = mon.state === 'sleep' ? 0.25 : mon.state === 'on' ? 0.75 : 1
    const fl = 0.85 + 0.15 * wave(F.t, 7.5, mon.idx) * wave(F.t, 2.5, mon.idx * 2)
    const nx = Math.cos(f.facing)
    const ny = Math.sin(f.facing)
    const col =
      mon.state === 'alert' ? '#ffc35a' : mon.state === 'ok' ? '#8ef0a8' : mix(C.glow, mon.color, 0.3)
    floorLight(ctx, f.x + nx * 1.1, f.y + ny * 1.1, 1.35, 1.35, col, 0.3 * lightAmt * pw * fl)
    floorLight(ctx, f.x + nx * 0.35, f.y + ny * 0.35, 0.65, 0.65, col, 0.36 * lightAmt * pw * fl, 0.72)
  }
  // meeting rooms light up for their meeting
  for (const rf of F.rooms) {
    const room = L.rooms[rf.index]
    if (!room || rf.power < 0.01) continue
    floorLight(ctx, room.x0 + 6.8, 1.4, 2.6, 1.6, '#9fd6ff', 0.22 * Math.max(lightAmt, 0.35) * rf.power)
    if (C.night) floorLight(ctx, room.x0 + 4.5, 3.3, 3.4, 2.4, C.lamp, 0.16 * rf.power)
  }
}

/**
 * Expanding floor rings under an agent: bold amber while an approval waits for the operator, a quiet slate
 * ripple while the agent only waits on its own terminal, green or red right after a decision.
 */
export function drawFloorRings(ctx: Ctx, F: Frame): void {
  for (const c of F.chars) {
    if (!c.ring) continue
    const { kind, u } = c.ring
    const quiet = kind === 'wait'
    const col = kind === 'pending' ? '#f5a524' : quiet ? '#8c9db0' : kind === 'ok' ? '#22b573' : '#e5484d'
    const glow = kind === 'pending' ? '#ffb84a' : quiet ? '#b8c5d3' : kind === 'ok' ? '#5fe08f' : '#ff7a7a'
    const fade = kind === 'pending' || quiet ? smooth(u / 0.3) : 1 - smooth((u - 0.6) / 0.8)
    if (fade <= 0.01) continue
    floorLight(ctx, c.pose.x, c.pose.y, 1.15, 1.15, glow, (quiet ? 0.12 : 0.3) * fade)
    ctx.save()
    toFloor(ctx, 0)
    ctx.translate(c.pose.x, c.pose.y)
    // a solid disc the agent stands on, then rings rippling out of it
    ctx.globalAlpha = (quiet ? 0.15 : 0.28) * fade
    ctx.fillStyle = col
    ctx.beginPath()
    ctx.arc(0, 0, 0.42, 0, TAU)
    ctx.fill()
    ctx.globalAlpha = (quiet ? 0.6 : 0.95) * fade
    ctx.lineWidth = quiet ? 0.045 : 0.07
    ctx.strokeStyle = col
    ctx.beginPath()
    ctx.arc(0, 0, 0.42, 0, TAU)
    ctx.stroke()
    const n = quiet ? 1 : 2
    for (let i = 0; i < n; i++) {
      const ph = ((((quiet ? u * 0.45 : u * 0.85) + i * 0.5) % 1) + 1) % 1
      const r = 0.42 + ph * (quiet ? 0.6 : 0.95)
      ctx.globalAlpha = (1 - ph) * (quiet ? 0.5 : 0.95) * fade
      ctx.lineWidth = (quiet ? 0.06 : 0.11) * (1 - ph * 0.5)
      ctx.beginPath()
      ctx.arc(0, 0, r, 0, TAU)
      ctx.stroke()
    }
    ctx.restore()
  }
}

/** Soft highlight under the selected or hovered agent. */
export function drawSelection(ctx: Ctx, F: Frame): void {
  for (const c of F.chars) {
    if (!c.selected && !c.hovered) continue
    ctx.save()
    toFloor(ctx, 0)
    ctx.translate(c.pose.x, c.pose.y)
    ctx.lineWidth = c.selected ? 0.07 : 0.05
    ctx.strokeStyle = rgba(c.look.color, c.selected ? 0.9 : 0.55)
    ctx.setLineDash(c.selected ? [] : [0.12, 0.09])
    ctx.beginPath()
    ctx.arc(0, 0, 0.5 + (c.selected ? 0.03 * Math.sin(F.t * 4) : 0), 0, TAU)
    ctx.stroke()
    ctx.restore()
  }
}

/** Wall screen in each meeting room: live topic, who is in, recent lines and shared artifacts. */
export function drawWallScreens(ctx: Ctx, L: Layout, F: Frame): void {
  for (const rf of F.rooms) {
    const room = L.rooms[rf.index]
    if (room) drawWallScreen(ctx, room, rf, F)
  }
}

function drawWallScreen(ctx: Ctx, room: Room, rf: Frame['rooms'][number], F: Frame): void {
  const S = room.screen
  const pw = rf.power
  const q: Pt[] = [P(S.x0, 0, S.z0), P(S.x1, 0, S.z0), P(S.x1, 0, S.z1), P(S.x0, 0, S.z1)]
  const bez: Pt[] = [
    P(S.x0 - 0.09, 0, S.z0 - 0.09),
    P(S.x1 + 0.09, 0, S.z0 - 0.09),
    P(S.x1 + 0.09, 0, S.z1 + 0.09),
    P(S.x0 - 0.09, 0, S.z1 + 0.09),
  ]
  pathRound(ctx, bez, 4)
  ctx.fillStyle = C.night ? '#1c1a26' : '#3d3a40'
  ctx.fill()
  ctx.save()
  pathPoly(ctx, q)
  ctx.clip()
  ctx.save()
  toWallY(ctx, 0, S.z1)
  ctx.translate(S.x0, 0)
  ctx.scale(1 / 40, 1 / 40)
  const w = (S.x1 - S.x0) * 40
  const h = (S.z1 - S.z0) * 40
  let g = ctx.createLinearGradient(0, 0, w, h)
  g.addColorStop(0, '#2a3446')
  g.addColorStop(1, '#1b2232')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  const m = rf.meeting
  if (pw > 0.01 && m) {
    ctx.globalAlpha = pw
    g = ctx.createLinearGradient(0, 0, w, h)
    g.addColorStop(0, '#2f4a63')
    g.addColorStop(1, '#253552')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, w, h)
    const paused = m.status === 'paused'
    const ended = m.status === 'ended'
    ctx.fillStyle = paused ? '#e0a23a' : ended ? '#7d8796' : '#e8805f'
    rrect(ctx, 6, 5, paused ? 34 : ended ? 30 : 23, 9, 4.5)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.font = `800 6px ${FONT}`
    ctx.fillText(paused ? 'PAUSED' : ended ? 'ENDED' : 'LIVE', 11.5, 9.8)
    ctx.fillStyle = '#ffffff'
    ctx.font = `750 9.5px ${FONT}`
    const tx = paused ? 45 : ended ? 41 : 34
    ctx.fillText(ellipsize(ctx, `750 9.5px ${FONT}`, m.topic, w - tx - 10 - rf.members * 9), tx, 10)
    const colors = F.chars
      .filter((c) => c.inMeeting && (c.pose.spot ?? '').includes(`:${rf.index}:`))
      .map((c) => c.look.color)
    colors.slice(0, 8).forEach((col, i) => {
      ctx.beginPath()
      ctx.arc(w - 10 - i * 9, 9.6, 3.6, 0, TAU)
      ctx.fillStyle = col
      ctx.fill()
    })
    const art = rf.artU
    if (art < 0 || !rf.artifact) {
      ctx.font = `600 6.5px ${FONT}`
      const lines = rf.lines.length
        ? rf.lines.map((l) => `${l.who}: ${l.text}`)
        : (m.agenda ?? '')
            .split('\n')
            .filter((s) => s.trim())
            .slice(0, 3)
      lines.slice(-3).forEach((s, i) => {
        ctx.fillStyle = 'rgba(255,255,255,0.75)'
        ctx.fillText(ellipsize(ctx, `600 6.5px ${FONT}`, s, w - 16), 8, 24 + i * 9.5)
      })
    } else {
      const k = easeBack(art / 0.55)
      const y = lerp(h + 4, 19, k)
      ctx.fillStyle = 'rgba(0,0,0,0.25)'
      rrect(ctx, 7, y + 2, w - 14, 30, 6)
      ctx.fill()
      ctx.fillStyle = '#fffaf2'
      rrect(ctx, 6, y, w - 12, 30, 6)
      ctx.fill()
      ctx.fillStyle = '#7fa784'
      rrect(ctx, 11, y + 5, 14, 19, 3)
      ctx.fill()
      ctx.fillStyle = 'rgba(255,255,255,0.85)'
      for (let i = 0; i < 3; i++) ctx.fillRect(14, y + 10 + i * 4, 8, 1.4)
      ctx.fillStyle = '#3a2e27'
      ctx.font = `700 8.6px ${MONO}`
      ctx.fillText(ellipsize(ctx, `700 8.6px ${MONO}`, rf.artifact.name, w - 70), 30, y + 11)
      ctx.fillStyle = '#8a7a6c'
      ctx.font = `600 6px ${MONO}`
      ctx.fillText('shared in this meeting', 30, y + 21.5)
      ctx.fillStyle = '#6c9a70'
      rrect(ctx, w - 30, y + 5.5, 18, 10, 5)
      ctx.fill()
      ctx.fillStyle = '#fff'
      ctx.font = `800 7px ${FONT}`
      ctx.fillText(`v${rf.artifact.version}`, w - 26, y + 10.8)
      if (art < 0.8) {
        ctx.globalAlpha = pw * (1 - art / 0.8) * 0.6
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, w, h)
      }
    }
    ctx.globalAlpha = 1
  } else {
    ctx.fillStyle = 'rgba(255,255,255,0.1)'
    ctx.font = `700 7px ${FONT}`
    ctx.fillText(`room ${room.index + 1} · free`, 8, h - 9)
  }
  g = ctx.createLinearGradient(0, 0, w, h)
  g.addColorStop(0, 'rgba(255,255,255,0.10)')
  g.addColorStop(0.35, 'rgba(255,255,255,0.03)')
  g.addColorStop(0.36, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)
  ctx.restore()
  ctx.restore()
  if (pw > 0.01) {
    const c = P((S.x0 + S.x1) / 2, 0.2, (S.z0 + S.z1) / 2)
    glowAt(ctx, c[0], c[1], 120, '#8ccfff', (C.night ? 0.22 : 0.08) * pw)
  }
}
