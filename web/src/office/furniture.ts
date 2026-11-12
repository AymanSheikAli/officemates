// Furniture renderers. Each draws one Furniture spec in iso px (zoom 1). `drawStatic` never depends on time
// (the renderer may cache it); `drawDynamic` adds the moving parts (screens, steam, LEDs) every frame.

import type { Frame } from './frame'
import { DESK_H, P, type Pt } from './iso'
import type { DeskItem, Furniture } from './layout'
import { hash, prng, TAU, wave } from './math'
import {
  clayBall,
  clayBox,
  clayCyl,
  dark,
  FONT,
  glowAt,
  mix,
  pathPoly,
  pathRound,
  rgba,
  rrect,
  tint,
  toWallY,
} from './prims'
import { C } from './theme'

type Ctx = CanvasRenderingContext2D

function quadOn(plane: 'x' | 'y', c: number, a0: number, a1: number, z0: number, z1: number): Pt[] {
  return plane === 'x'
    ? [P(c, a0, z0), P(c, a1, z0), P(c, a1, z1), P(c, a0, z1)]
    : [P(a0, c, z0), P(a1, c, z0), P(a1, c, z1), P(a0, c, z1)]
}

function fillQuad(ctx: Ctx, q: Pt[], col: string, r = 0): void {
  if (r) pathRound(ctx, q, r)
  else pathPoly(ctx, q)
  ctx.fillStyle = col
  ctx.fill()
}

const nightify = (col: string): string => (C.night ? mix(col, '#2b2442', 0.42) : col)

export function leafCluster(ctx: Ctx, cx: number, cy: number, r: number, n: number, seed: number): void {
  const rnd = prng(seed)
  for (let i = 0; i < n; i++) {
    const a = rnd() * TAU
    const d = rnd() * r * 0.6
    const rr = r * (0.45 + rnd() * 0.35)
    const col = i % 3 === 0 ? C.leafD : i % 3 === 1 ? C.leaf : C.leafL
    ctx.save()
    ctx.translate(cx + Math.cos(a) * d, cy + Math.sin(a) * d * 0.6 - r * 0.3)
    ctx.rotate(a * 0.5)
    const g = ctx.createRadialGradient(-rr * 0.3, -rr * 0.3, 0, 0, 0, rr)
    g.addColorStop(0, tint(col, 0.18))
    g.addColorStop(1, dark(col, 0.12))
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.ellipse(0, 0, rr, rr * 0.62, 0, 0, TAU)
    ctx.fill()
    ctx.restore()
  }
}

// ---------------------------------------------------------------- chairs, desks, monitors
function drawChairSeat(ctx: Ctx, n: Extract<Furniture, { kind: 'chair' }>): void {
  const { x, y } = n
  const col = nightify(n.col)
  if (n.style === 'meet') {
    clayCyl(ctx, x, y, 0, 0.2, 0.05, C.night ? '#3a3440' : '#cdbda8')
    clayCyl(ctx, x, y, 0.05, 0.05, 0.3, C.woodD)
  } else {
    clayCyl(ctx, x, y, 0, 0.24, 0.04, C.char)
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * TAU + 0.3
      const p = P(x + Math.cos(a) * 0.23, y + Math.sin(a) * 0.23, 0.03)
      ctx.beginPath()
      ctx.arc(p[0], p[1], 1.8, 0, TAU)
      ctx.fillStyle = dark(C.char, 0.2)
      ctx.fill()
    }
    clayCyl(ctx, x, y, 0.04, 0.045, 0.28, C.metal)
  }
  clayBox(ctx, x - 0.26, y - 0.26, 0.45 - 0.12, 0.52, 0.52, 0.12, col, { r: 6, ao: 0.4 })
}

function drawChairBack(ctx: Ctx, n: Extract<Furniture, { kind: 'chairBack' }>): void {
  const { x, y, facing } = n
  const col = nightify(n.col)
  const alongX = Math.abs(Math.cos(facing)) > 0.5
  const z0 = 0.45 + 0.06
  if (alongX) clayBox(ctx, x - 0.05, y - 0.25, z0, 0.1, 0.5, 0.5, col, { r: 6, ao: 0.3 })
  else clayBox(ctx, x - 0.25, y - 0.05, z0, 0.5, 0.1, 0.5, col, { r: 6, ao: 0.3 })
}

function drawDesk(ctx: Ctx, n: Extract<Furniture, { kind: 'desk' }>): void {
  const { x, y, w, d } = n
  const longX = w >= d
  const top = DESK_H - 0.08
  const legCol = C.night ? dark(C.wood, 0.05) : C.wood
  if (longX) {
    clayBox(ctx, x + 0.05, y + 0.07, 0, 0.11, d - 0.14, top, legCol, { r: 3 })
    clayBox(ctx, x + w - 0.16, y + 0.07, 0, 0.11, d - 0.14, top, legCol, { r: 3 })
  } else {
    clayBox(ctx, x + 0.07, y + 0.05, 0, w - 0.14, 0.11, top, legCol, { r: 3 })
    clayBox(ctx, x + 0.07, y + d - 0.16, 0, w - 0.14, 0.11, top, legCol, { r: 3 })
  }
  clayBox(ctx, x, y, top, w, d, 0.08, C.woodL, { l: C.wood, rt: C.woodD, top: C.woodL, r: 5 })
  for (const it of n.items) drawDeskItem(ctx, it)
}

function drawDeskItem(ctx: Ctx, it: DeskItem): void {
  const z = DESK_H
  switch (it.k) {
    case 'kb': {
      const w = it.a === 'x' ? 0.52 : 0.18
      const d = it.a === 'x' ? 0.18 : 0.52
      clayBox(ctx, it.x - w / 2, it.y - d / 2, z, w, d, 0.03, C.night ? '#5d566b' : '#f7f1e8', {
        r: 2,
        ao: 0,
        rim: 0.25,
      })
      return
    }
    case 'mug': {
      const c = it.c ?? '#e9a07f'
      clayCyl(ctx, it.x, it.y, z, 0.065, 0.11, c)
      const p = P(it.x, it.y, z + 0.11)
      ctx.beginPath()
      ctx.ellipse(p[0], p[1], 3.2, 1.6, 0, 0, TAU)
      ctx.fillStyle = '#5a3a28'
      ctx.fill()
      const hp = P(it.x + 0.08, it.y, z + 0.055)
      ctx.beginPath()
      ctx.arc(hp[0], hp[1], 2.4, -1.2, 1.2)
      ctx.strokeStyle = c
      ctx.lineWidth = 1.6
      ctx.stroke()
      return
    }
    case 'laptop': {
      clayBox(ctx, it.x - 0.2, it.y - 0.14, z, 0.4, 0.28, 0.025, C.night ? '#7d7788' : '#d9d4cf', {
        r: 2,
        ao: 0,
      })
      clayBox(ctx, it.x - 0.2, it.y + 0.1, z + 0.025, 0.4, 0.035, 0.24, C.night ? '#8a8496' : '#e3dfda', {
        r: 2,
        ao: 0,
      })
      return
    }
    case 'tablet':
      clayBox(ctx, it.x - 0.16, it.y - 0.12, z, 0.32, 0.24, 0.02, '#2f3440', { r: 2, ao: 0, top: '#3a3f4c' })
      return
    case 'plant': {
      clayCyl(ctx, it.x, it.y, z, 0.07, 0.09, C.terra)
      const p = P(it.x, it.y, z + 0.2)
      leafCluster(ctx, p[0], p[1], 7, 4, 41)
      return
    }
    case 'books': {
      const cols = ['#c9765e', '#7aa58a', '#e2bc6a']
      for (let i = 0; i < 3; i++) {
        const c = cols[i] as string
        clayBox(
          ctx,
          it.x - 0.13 + i * 0.01,
          it.y - 0.17,
          z + i * 0.04,
          0.26,
          0.34,
          0.04,
          C.night ? dark(c, 0.3) : c,
          { r: 1.5, ao: 0, rim: 0.2 },
        )
      }
      return
    }
    case 'papers':
      for (let i = 0; i < 2; i++)
        clayBox(
          ctx,
          it.x - 0.15 + i * 0.03,
          it.y - 0.11 - i * 0.02,
          z + i * 0.01,
          0.3,
          0.22,
          0.008,
          C.night ? '#bdb2a8' : '#fffdf8',
          { r: 1, ao: 0, rim: 0 },
        )
      return
    case 'duck': {
      const p = P(it.x, it.y, z + 0.08)
      clayBall(ctx, p[0], p[1], 5, '#f5cf4a')
      clayBall(ctx, p[0] + 2.5, p[1] - 5, 3.4, '#f5cf4a')
      ctx.fillStyle = '#e9853a'
      ctx.beginPath()
      ctx.ellipse(p[0] + 5.6, p[1] - 4.6, 2, 1.1, 0.2, 0, TAU)
      ctx.fill()
      ctx.fillStyle = '#2b2020'
      ctx.beginPath()
      ctx.arc(p[0] + 3.3, p[1] - 6, 0.6, 0, TAU)
      ctx.fill()
      return
    }
  }
}

/** Monitor whose screen glows and scrolls while its owner works, alerts while they wait. */
function drawMonitor(ctx: Ctx, n: Extract<Furniture, { kind: 'monitor' }>, F: Frame): void {
  const { x, y, facing } = n
  const mon = F.monitors.get(n.owner) ?? { state: 'off' as const, color: '#9fe0ff', idx: 0 }
  const st = mon.state
  const alongX = Math.abs(Math.cos(facing)) > 0.5
  const nx = Math.round(Math.cos(facing))
  const ny = Math.round(Math.sin(facing))
  const z0 = DESK_H + 0.14
  const h = 0.5
  const half = 0.46
  const th = 0.07
  const sx = x - nx * 0.06
  const sy = y - ny * 0.06
  clayBox(ctx, sx - 0.13, sy - 0.1, DESK_H, 0.26, 0.2, 0.025, C.char, { r: 3, ao: 0, rim: 0.15 })
  clayBox(ctx, sx - 0.035, sy - 0.035, DESK_H + 0.02, 0.07, 0.07, 0.16, C.night ? '#4e4858' : '#bdb3a7', {
    r: 1.5,
    ao: 0,
    rim: 0,
  })
  const bx = alongX ? x - th / 2 : x - half
  const by = alongX ? y - half : y - th / 2
  const bw = alongX ? th : half * 2
  const bd = alongX ? half * 2 : th
  const shell = C.night ? '#3b3645' : '#e9e2d8'
  clayBox(ctx, bx, by, z0, bw, bd, h, shell, { r: 3.5, l: shell, rt: dark(shell, 0.14), ao: 0.2 })
  const visible = nx > 0 || ny > 0
  const fl = 0.86 + 0.14 * wave(F.t, 7.5, mon.idx * 1.7) * wave(F.t, 1.5, mon.idx)
  const pow = st === 'off' ? 0 : st === 'away' ? 0.12 : st === 'sleep' ? 0.3 : st === 'on' ? 0.8 : 1
  const gcol = st === 'alert' ? '#ffc35a' : st === 'ok' ? '#8ef0a8' : mix(C.glow, mon.color, 0.25)
  if (visible) {
    const ins = 0.045
    const zt = z0 + h - ins
    const zb = z0 + ins + 0.02
    let TL: Pt
    let TR: Pt
    let BL: Pt
    if (alongX) {
      const xf = x + th / 2
      TL = P(xf, y + half - ins, zt)
      TR = P(xf, y - half + ins, zt)
      BL = P(xf, y + half - ins, zb)
    } else {
      const yf = y + th / 2
      TL = P(x - half + ins, yf, zt)
      TR = P(x + half - ins, yf, zt)
      BL = P(x - half + ins, yf, zb)
    }
    ctx.save()
    ctx.transform(
      (TR[0] - TL[0]) / 60,
      (TR[1] - TL[1]) / 60,
      (BL[0] - TL[0]) / 32,
      (BL[1] - TL[1]) / 32,
      TL[0],
      TL[1],
    )
    drawScreenContent(ctx, F.t, st, mon.color, mon.idx, fl)
    ctx.restore()
    if (pow > 0) {
      const c: Pt = [(TR[0] + BL[0]) / 2, (TR[1] + BL[1]) / 2]
      glowAt(ctx, c[0], c[1], 56, gcol, (C.night ? 0.42 : 0.07) * pow * fl)
    }
  } else if (pow > 0) {
    const c = P(x + nx * 0.1, y + ny * 0.1, z0 + h * 0.62)
    glowAt(ctx, c[0], c[1], 50, gcol, (C.night ? 0.3 : 0.05) * pow * fl)
    const L = P(alongX ? x : x - half, alongX ? y + half : y, z0 + h)
    const R = P(alongX ? x : x + half, alongX ? y - half : y, z0 + h)
    ctx.strokeStyle = rgba(gcol, (C.night ? 0.55 : 0.18) * pow)
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.moveTo(L[0], L[1] - 0.5)
    ctx.lineTo(R[0], R[1] - 0.5)
    ctx.stroke()
  }
}

/** Screen content in a 60 x 32 local box. */
function drawScreenContent(ctx: Ctx, t: number, st: string, color: string, idx: number, fl: number): void {
  const bg = st === 'alert' ? '#5a4220' : st === 'ok' ? '#1f4a35' : st === 'off' ? '#1d2027' : C.screen
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, 60, 32)
  if (st === 'work' || st === 'on') {
    const scroll = st === 'work' ? (t * 6) % 6 : 0
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, 60, 32)
    ctx.clip()
    for (let i = -1; i < 8; i++) {
      const line = i + Math.floor(t * (st === 'work' ? 1 : 0))
      const r2 = prng(idx * 101 + line * 7 + 3)
      const yy = 3 + i * 4.5 - scroll * 0.75 + 4.5
      const indent = Math.floor(r2() * 3) * 4
      const len = 10 + r2() * 30
      ctx.fillStyle =
        r2() > 0.6 ? rgba(color, 0.95) : r2() > 0.5 ? 'rgba(160,215,240,0.85)' : 'rgba(235,230,220,0.6)'
      ctx.fillRect(4 + indent, yy, len, 2)
      if (r2() > 0.55) {
        ctx.fillStyle = 'rgba(240,200,120,0.75)'
        ctx.fillRect(4 + indent + len + 2, yy, 6 + r2() * 8, 2)
      }
    }
    ctx.restore()
    if (st === 'work' && wave(t, 2) > 0) {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(48, 25, 3, 3)
    }
    ctx.fillStyle = `rgba(255,255,255,${(0.06 * fl).toFixed(3)})`
    ctx.fillRect(0, 0, 60, 32)
  } else if (st === 'alert') {
    const p = 0.6 + 0.4 * Math.abs(wave(t, 1.5))
    ctx.fillStyle = `rgba(255,195,90,${p.toFixed(2)})`
    rrect(ctx, 6, 6, 48, 20, 5)
    ctx.fill()
    ctx.fillStyle = '#4a3010'
    ctx.font = `800 9px ${FONT}`
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillText('approve?', 12, 16.5)
  } else if (st === 'ok') {
    ctx.strokeStyle = '#8ef0a8'
    ctx.lineWidth = 3.4
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(22, 16)
    ctx.lineTo(28, 22)
    ctx.lineTo(39, 10)
    ctx.stroke()
  } else if (st === 'sleep') {
    const px = 30 + 18 * Math.sin((t * TAU) / 14)
    const py = 16 + 8 * Math.sin((t * TAU) / 10.5)
    ctx.fillStyle = rgba(color, 0.5)
    ctx.beginPath()
    ctx.arc(px, py, 3, 0, TAU)
    ctx.fill()
  } else if (st === 'away') {
    ctx.fillStyle = 'rgba(255,255,255,0.05)'
    ctx.fillRect(0, 0, 60, 32)
    ctx.fillStyle = rgba(color, 0.55)
    ctx.beginPath()
    ctx.arc(30, 14, 5, 0, TAU)
    ctx.fill()
    ctx.fillStyle = 'rgba(255,255,255,0.25)'
    rrect(ctx, 20, 22, 20, 3, 1.5)
    ctx.fill()
  } else {
    // off: a faint reflection only
    ctx.fillStyle = 'rgba(255,255,255,0.04)'
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(22, 0)
    ctx.lineTo(10, 32)
    ctx.lineTo(0, 32)
    ctx.closePath()
    ctx.fill()
  }
}

function drawDivider(ctx: Ctx, n: Extract<Furniture, { kind: 'divider' }>): void {
  const { x, y, w, d } = n
  const alongX = w > d
  clayBox(ctx, x, y, 0, w, d, 1.06, C.sage, { r: 4, l: C.sage, rt: C.sageD, top: C.sageL })
  clayBox(ctx, x - 0.02, y - 0.02, 1.06, w + 0.04, d + 0.04, 0.06, C.woodL, {
    r: 3,
    l: C.wood,
    rt: C.woodD,
    ao: 0,
  })
  const notes = ['#f6d86b', '#f2a48c', '#a9d3c0']
  const rnd = prng(Math.floor(x * 31 + y * 17))
  for (let i = 0; i < 3; i++) {
    const a0 = (alongX ? x : y) + 0.25 + i * 0.32 + rnd() * 0.08
    const z0 = 0.78 + (i % 2) * 0.1
    const q = alongX
      ? quadOn('y', y + d + 0.002, a0, a0 + 0.2, z0, z0 + 0.18)
      : quadOn('x', x + w + 0.002, a0 + 0.9, a0 + 1.1, z0, z0 + 0.18)
    const nc = notes[i] as string
    fillQuad(ctx, q, C.night ? dark(nc, 0.35) : nc, 1)
  }
}

// ---------------------------------------------------------------- lounge
function drawSofa(ctx: Ctx, n: Extract<Furniture, { kind: 'sofa' }>): void {
  const { x, y } = n
  const s = C.sage
  clayBox(ctx, x, y, 0, 1.05, 3.0, 0.4, s, { r: 6, rt: C.sageD })
  clayBox(ctx, x, y, 0.4, 0.34, 3.0, 0.52, s, { r: 8, rt: C.sageD, top: tint(s, 0.2) })
  clayBox(ctx, x + 0.02, y, 0.4, 1.0, 0.3, 0.27, s, { r: 7, rt: C.sageD })
  clayBox(ctx, x + 0.33, y + 0.3, 0.4, 0.7, 1.2, 0.12, C.sageL, { r: 7, rt: C.sage })
  clayBox(ctx, x + 0.33, y + 1.5, 0.4, 0.7, 1.2, 0.12, C.sageL, { r: 7, rt: C.sage })
  clayBox(ctx, x + 0.32, y + 0.55, 0.52, 0.16, 0.5, 0.36, C.terra, { r: 7, rt: C.terraD, top: C.terraL })
  clayBox(ctx, x + 0.32, y + 2.0, 0.52, 0.16, 0.52, 0.36, C.cream, { r: 7, rt: C.creamD })
  clayBox(ctx, x + 0.02, y + 2.7, 0.4, 1.0, 0.3, 0.27, s, { r: 7, rt: C.sageD })
}

function drawCoffeeTable(ctx: Ctx, n: Extract<Furniture, { kind: 'coffeeTable' }>): void {
  const { x, y } = n
  clayBox(ctx, x + 0.1, y + 0.1, 0, 1.0, 0.75, 0.24, C.woodD, { r: 4 })
  clayBox(ctx, x, y, 0.24, 1.2, 0.95, 0.07, C.woodL, { l: C.wood, rt: C.woodD, r: 6 })
  clayCyl(ctx, x + 0.8, y + 0.25, 0.31, 0.07, 0.1, C.cream)
  clayBox(ctx, x + 0.2, y + 0.45, 0.31, 0.42, 0.3, 0.05, C.terra, { r: 2, ao: 0 })
  clayBox(ctx, x + 0.24, y + 0.42, 0.36, 0.36, 0.28, 0.04, C.cream, { r: 2, ao: 0 })
}

function drawCounter(ctx: Ctx, n: Extract<Furniture, { kind: 'counter' }>): void {
  const { x, y } = n
  clayBox(ctx, x, y, 0, 2.95, 0.78, 0.84, C.night ? '#5a6a5f' : '#a9bea5', { r: 4, top: C.woodL })
  for (let i = 1; i < 3; i++)
    fillQuad(
      ctx,
      quadOn('y', y + 0.78 + 0.002, x + i * 0.98 - 0.01, x + i * 0.98 + 0.01, 0.1, 0.74),
      'rgba(40,30,30,0.18)',
    )
  for (let i = 0; i < 3; i++) {
    const p = P(x + 0.49 + i * 0.98, y + 0.78, 0.66)
    ctx.fillStyle = C.night ? '#d9c18f' : '#c79a52'
    ctx.beginPath()
    ctx.ellipse(p[0], p[1], 3.2, 1.6, 0.46, 0, TAU)
    ctx.fill()
  }
  clayBox(ctx, x - 0.03, y - 0.02, 0.84, 3.01, 0.84, 0.08, C.woodL, { l: C.wood, rt: C.woodD, r: 4, ao: 0 })
  const mx = x + 0.45
  const my = y + 0.12
  const mz = 0.92
  clayBox(ctx, mx, my, mz, 0.62, 0.52, 0.62, C.terra, { r: 7, rt: C.terraD, top: C.terraL })
  fillQuad(
    ctx,
    quadOn('y', my + 0.52 + 0.003, mx + 0.12, mx + 0.5, mz + 0.12, mz + 0.42),
    C.night ? '#3a2a2a' : '#4a3430',
    3,
  )
  clayCyl(ctx, mx + 0.31, my + 0.62, mz, 0.07, 0.09, C.cream)
  const lp = P(mx + 0.5, my + 0.52, mz + 0.5)
  ctx.fillStyle = C.night ? '#9dffb8' : '#5fcf7f'
  ctx.beginPath()
  ctx.arc(lp[0], lp[1], 1.6, 0, TAU)
  ctx.fill()
  if (C.night) glowAt(ctx, lp[0], lp[1], 8, '#9dffb8', 0.4)
  clayCyl(ctx, x + 1.7, y + 0.38, 0.92, 0.12, 0.26, C.night ? '#8d93a8' : '#d8e6ea')
  clayCyl(ctx, x + 1.7, y + 0.38, 1.18, 0.07, 0.04, C.woodD)
  clayCyl(ctx, x + 2.15, y + 0.4, 0.92, 0.07, 0.1, C.sage)
  clayCyl(ctx, x + 2.38, y + 0.33, 0.92, 0.07, 0.1, C.terraL)
  const p2 = P(x + 2.65, y + 0.33, 0.92)
  leafCluster(ctx, p2[0], p2[1] - 6, 9, 5, 77)
}

function drawCounterSteam(ctx: Ctx, n: Extract<Furniture, { kind: 'counter' }>, F: Frame): void {
  const mx = n.x + 0.45
  const my = n.y + 0.12
  for (let i = 0; i < 3; i++) {
    const ph = (F.t / 3 + i / 3) % 1
    const p = P(mx + 0.31, my + 0.62, 0.92 + 0.14 + ph * 0.5)
    ctx.fillStyle = `rgba(255,255,255,${(0.5 * Math.sin(ph * Math.PI)).toFixed(3)})`
    ctx.beginPath()
    ctx.arc(p[0] + Math.sin(ph * 7 + i) * 2.5, p[1], 2 + ph * 3, 0, TAU)
    ctx.fill()
  }
}

function drawPlant(ctx: Ctx, n: Extract<Furniture, { kind: 'plant' }>): void {
  const { cx, cy, r, h, seed, big } = n
  clayCyl(ctx, cx, cy, 0, r, r * 1.35, C.pot, { top: dark(C.pot, 0.25) })
  const s = P(cx, cy, r * 1.35)
  ctx.fillStyle = '#5b4436'
  ctx.beginPath()
  ctx.ellipse(s[0], s[1], r * 38, r * 19, 0, 0, TAU)
  ctx.fill()
  const pTop = P(cx, cy, h * 0.62)
  if (big) {
    ctx.strokeStyle = C.leafD
    ctx.lineWidth = 2
    ctx.beginPath()
    for (let i = 0; i < 5; i++) {
      const a = (i / 5 - 0.5) * 1.6
      ctx.moveTo(s[0], s[1])
      ctx.quadraticCurveTo(s[0] + a * 10, pTop[1] + 10, pTop[0] + a * 22, pTop[1] - 6 + Math.abs(a) * 10)
    }
    ctx.stroke()
    leafCluster(ctx, pTop[0], pTop[1], h * 17, 14, seed)
  } else leafCluster(ctx, pTop[0], pTop[1] + 4, h * 19, 10, seed)
}

function drawFloorLamp(ctx: Ctx, n: Extract<Furniture, { kind: 'lamp' }>): void {
  const { cx, cy } = n
  clayCyl(ctx, cx, cy, 0, 0.18, 0.04, C.char)
  const a = P(cx, cy, 0.04)
  const b = P(cx, cy, 1.55)
  ctx.strokeStyle = C.night ? '#8a8292' : '#7c7068'
  ctx.lineWidth = 2.2
  ctx.beginPath()
  ctx.moveTo(a[0], a[1])
  ctx.lineTo(b[0], b[1])
  ctx.stroke()
  const top = P(cx, cy, 1.9)
  const bot = P(cx, cy, 1.5)
  const rt = 9
  const rb = 15
  ctx.beginPath()
  ctx.moveTo(top[0] - rt, top[1])
  ctx.lineTo(top[0] + rt, top[1])
  ctx.lineTo(bot[0] + rb, bot[1])
  ctx.ellipse(bot[0], bot[1], rb, rb * 0.45, 0, 0, Math.PI)
  ctx.lineTo(top[0] - rt, top[1])
  ctx.closePath()
  const g = ctx.createLinearGradient(bot[0] - rb, 0, bot[0] + rb, 0)
  g.addColorStop(0, C.night ? '#ffe6b8' : '#fbf1e2')
  g.addColorStop(1, C.night ? '#f0b870' : '#e8d8c2')
  ctx.fillStyle = g
  ctx.fill()
  if (C.night) {
    glowAt(ctx, bot[0], bot[1] + 6, 70, '#ffcc80', 0.3)
    glowAt(ctx, bot[0], bot[1] + 3, 22, '#fff0c8', 0.5)
  }
}

function drawPouf(ctx: Ctx, n: Extract<Furniture, { kind: 'pouf' }>): void {
  clayCyl(ctx, n.cx, n.cy, 0, 0.4, 0.34, C.terra, { top: C.terraL, rt: C.terraD })
  const p = P(n.cx, n.cy, 0.34)
  ctx.fillStyle = C.terraD
  ctx.beginPath()
  ctx.ellipse(p[0], p[1], 2.4, 1.3, 0, 0, TAU)
  ctx.fill()
}

function drawCooler(ctx: Ctx, n: Extract<Furniture, { kind: 'cooler' }>): void {
  const { cx, cy } = n
  clayBox(ctx, cx - 0.24, cy - 0.24, 0, 0.48, 0.48, 0.92, C.cream, { r: 5, rt: C.creamD })
  fillQuad(
    ctx,
    quadOn('y', cy + 0.24 + 0.003, cx - 0.12, cx + 0.12, 0.52, 0.72),
    C.night ? '#2f2b38' : '#d9cfc2',
    2,
  )
  for (const [dx, col] of [
    [-0.06, '#e2725b'],
    [0.06, '#5b8ee2'],
  ] as const) {
    const p = P(cx + dx, cy + 0.26, 0.68)
    ctx.fillStyle = col
    ctx.beginPath()
    ctx.arc(p[0], p[1], 1.7, 0, TAU)
    ctx.fill()
  }
  ctx.save()
  ctx.globalAlpha = 0.85
  clayCyl(ctx, cx, cy, 0.92, 0.2, 0.5, C.night ? '#5d7fb0' : '#a9d3ee', {
    top: C.night ? '#7d9cc8' : '#c9e6f6',
  })
  ctx.restore()
  const hi = P(cx - 0.1, cy + 0.08, 1.3)
  ctx.fillStyle = 'rgba(255,255,255,0.45)'
  ctx.fillRect(hi[0] - 1, hi[1] - 6, 2, 12)
}

function drawCoolerBubble(ctx: Ctx, n: Extract<Furniture, { kind: 'cooler' }>, F: Frame): void {
  const ph = (F.t / 3.5) % 1
  if (ph >= 0.5) return
  const b = P(n.cx + 0.03, n.cy + 0.05, 1.0 + ph * 0.8)
  ctx.strokeStyle = 'rgba(255,255,255,0.7)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.arc(b[0], b[1], 1.6, 0, TAU)
  ctx.stroke()
}

function drawShelf(ctx: Ctx, n: Extract<Furniture, { kind: 'shelf' }>): void {
  const { x, y } = n
  const w = 1.55
  const d = 0.5
  const h = 1.32
  clayBox(ctx, x, y, 0, w, d, h, C.wood, { r: 4, top: C.woodL, rt: C.woodD })
  const rnd = prng(5)
  const cols = ['#d9876a', '#9cb699', '#e7c47a', '#8ea6cf', '#c9b29a', '#b48fc4']
  for (let s = 0; s < 3; s++) {
    const z0 = 0.1 + s * 0.4
    fillQuad(
      ctx,
      quadOn('y', y + d + 0.002, x + 0.08, x + w - 0.08, z0, z0 + 0.32),
      C.night ? '#3d3036' : '#9c7550',
      2,
    )
    let u = x + 0.12
    while (u < x + w - 0.2) {
      const bw = 0.05 + rnd() * 0.06
      const bh = 0.18 + rnd() * 0.12
      const col = cols[Math.floor(rnd() * cols.length)] as string
      fillQuad(ctx, quadOn('y', y + d + 0.004, u, u + bw, z0, z0 + bh), C.night ? dark(col, 0.35) : col, 0.6)
      u += bw + 0.012
      if (rnd() > 0.8) u += 0.12
    }
  }
  const p = P(x + 1.2, y + 0.25, h)
  leafCluster(ctx, p[0], p[1] - 8, 10, 7, 9)
  clayCyl(ctx, x + 1.2, y + 0.25, h, 0.09, 0.12, C.terra)
  clayBox(ctx, x + 0.25, y + 0.15, h, 0.36, 0.06, 0.32, C.cream, { r: 2, ao: 0 })
}

function drawCoatStand(ctx: Ctx, n: Extract<Furniture, { kind: 'coat' }>): void {
  const { cx, cy } = n
  clayCyl(ctx, cx, cy, 0, 0.2, 0.04, C.woodD)
  const a = P(cx, cy, 0.04)
  const b = P(cx, cy, 1.72)
  ctx.strokeStyle = C.woodD
  ctx.lineWidth = 3
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.moveTo(a[0], a[1])
  ctx.lineTo(b[0], b[1])
  ctx.stroke()
  const sc = P(cx + 0.08, cy + 0.06, 1.45)
  ctx.fillStyle = C.terra
  rrect(ctx, sc[0] - 3, sc[1], 7, 26, 3.5)
  ctx.fill()
  const jk = P(cx - 0.05, cy + 0.12, 1.5)
  ctx.fillStyle = C.sageD
  rrect(ctx, jk[0] - 9, jk[1], 13, 30, 6)
  ctx.fill()
  clayBall(ctx, b[0], b[1], 3.4, C.woodL)
}

function drawBench(ctx: Ctx, n: Extract<Furniture, { kind: 'bench' }>): void {
  const { x, y, w } = n
  clayBox(ctx, x + 0.1, y + 0.1, 0, 0.18, 0.42, 0.3, C.woodD, { r: 2 })
  clayBox(ctx, x + w - 0.28, y + 0.1, 0, 0.18, 0.42, 0.3, C.woodD, { r: 2 })
  clayBox(ctx, x, y, 0.3, w, 0.62, 0.1, C.woodL, { l: C.wood, rt: C.woodD, r: 5 })
  clayBox(ctx, x + 0.25, y + 0.08, 0.4, 0.95, 0.46, 0.08, C.terraL, { r: 6, rt: C.terra, ao: 0 })
}

function drawPlanter(ctx: Ctx, n: Extract<Furniture, { kind: 'planter' }>): void {
  const { x, y, w } = n
  clayBox(ctx, x, y, 0, w, 0.62, 0.42, C.night ? '#8f8090' : '#e6d4bd', { r: 6, rt: dark(C.pot, 0.15) })
  const rnd = prng(17 + Math.floor(x))
  const count = Math.max(2, Math.round(w / 0.52))
  for (let i = 0; i < count; i++) {
    const p = P(x + 0.3 + i * ((w - 0.6) / Math.max(1, count - 1)), y + 0.31, 0.42)
    clayBall(ctx, p[0], p[1] - 7 - rnd() * 4, 9 + rnd() * 4, i % 2 ? C.leaf : C.leafL, { hi: 0.2 })
  }
}

function drawRack(ctx: Ctx, n: Extract<Furniture, { kind: 'rack' }>): void {
  const { x, y } = n
  const alongY = n.box.y1 - n.box.y0 > n.box.x1 - n.box.x0
  const w = n.box.x1 - n.box.x0
  const d = n.box.y1 - n.box.y0
  const col = C.night ? '#3d3a4c' : '#7d7584'
  clayBox(ctx, x, y, 0, w, d, 1.55, col, { r: 5, top: tint(col, 0.12) })
  for (let r = 0; r < 6; r++) {
    const z0 = 0.18 + r * 0.22
    const q = alongY
      ? quadOn('x', x + w + 0.003, y + 0.08, y + d - 0.08, z0, z0 + 0.15)
      : quadOn('y', y + d + 0.003, x + 0.08, x + w - 0.08, z0, z0 + 0.15)
    fillQuad(ctx, q, C.night ? '#2a2834' : '#47444e', 2)
  }
}

function drawRackLeds(ctx: Ctx, n: Extract<Furniture, { kind: 'rack' }>, F: Frame): void {
  const { x, y } = n
  const alongY = n.box.y1 - n.box.y0 > n.box.x1 - n.box.x0
  const w = n.box.x1 - n.box.x0
  const d = n.box.y1 - n.box.y0
  const t4 = Math.floor(F.t * 4)
  for (let r = 0; r < 6; r++) {
    const z0 = 0.18 + r * 0.22
    for (let k = 0; k < 3; k++) {
      const on = hash(r * 7 + k * 13 + t4 * 0.37 + (k === 0 ? 0 : t4)) > (k === 0 ? 0.15 : 0.45)
      const p = alongY
        ? P(x + w + 0.004, y + 0.2 + k * 0.1, z0 + 0.075)
        : P(x + 0.2 + k * 0.1, y + d + 0.004, z0 + 0.075)
      const col2 = k === 2 ? '#ffb74a' : '#6dffa0'
      ctx.fillStyle = on ? col2 : 'rgba(255,255,255,0.12)'
      ctx.beginPath()
      ctx.arc(p[0], p[1], 1.4, 0, TAU)
      ctx.fill()
      if (on && C.night) glowAt(ctx, p[0], p[1], 5, col2, 0.5)
    }
  }
}

function drawCredenza(ctx: Ctx, n: Extract<Furniture, { kind: 'credenza' }>): void {
  const { x, y, w } = n
  clayBox(ctx, x, y, 0, w, 0.5, 0.62, C.wood, { r: 4, top: C.woodL, rt: C.woodD })
  for (let i = 1; i < 3; i++)
    fillQuad(
      ctx,
      quadOn('y', y + 0.5 + 0.002, x + i * (w / 3) - 0.01, x + i * (w / 3) + 0.01, 0.08, 0.56),
      'rgba(40,25,20,0.22)',
    )
  const p = P(x + w - 0.45, y + 0.26, 0.62)
  leafCluster(ctx, p[0], p[1] - 9, 10, 7, 23)
  clayCyl(ctx, x + w - 0.45, y + 0.26, 0.62, 0.09, 0.12, C.cream)
}

function drawMeetTable(ctx: Ctx, n: Extract<Furniture, { kind: 'meetTable' }>): void {
  const { x, y, w, d } = n
  const cy = y + d / 2
  clayCyl(ctx, x + 0.9, cy, 0, 0.26, 0.04, C.woodD)
  clayCyl(ctx, x + 0.9, cy, 0.04, 0.09, 0.6, C.woodD)
  clayCyl(ctx, x + w - 0.9, cy, 0, 0.26, 0.04, C.woodD)
  clayCyl(ctx, x + w - 0.9, cy, 0.04, 0.09, 0.6, C.woodD)
  clayBox(ctx, x, y, DESK_H - 0.08, w, d, 0.08, C.woodL, { l: C.wood, rt: C.woodD, r: 14 })
  clayBox(ctx, x + 1.4, y + 0.35, DESK_H, 0.8, 0.7, 0.008, C.sageL, { r: 4, ao: 0, rim: 0 })
  clayCyl(ctx, x + 1.8, cy, DESK_H, 0.1, 0.05, C.char)
  clayCyl(ctx, x + 3.25, y + 0.35, DESK_H, 0.05, 0.13, C.night ? '#8fa7c8' : '#d6e9ef')
}

function drawMeetPuck(ctx: Ctx, n: Extract<Furniture, { kind: 'meetTable' }>, F: Frame): void {
  const room = F.rooms[n.room]
  const p = P(n.x + 1.8, n.y + n.d / 2, DESK_H + 0.05)
  const on = (room?.power ?? 0) > 0.5
  ctx.fillStyle = on ? '#9fd6ff' : '#6b6470'
  ctx.beginPath()
  ctx.ellipse(p[0], p[1], 3, 1.5, 0, 0, TAU)
  ctx.fill()
  if (on) glowAt(ctx, p[0], p[1], 10, '#9fd6ff', 0.35 * (room?.power ?? 0))
}

function drawGlass(ctx: Ctx, n: Extract<Furniture, { kind: 'glass' }>): void {
  const { plane, c, a0, a1 } = n
  const GH = 2.32
  fillQuad(ctx, quadOn(plane, c, a0, a1, 0.06, GH), C.glass)
  fillQuad(ctx, quadOn(plane, c, a0, a1, 0.96, 1.2), C.glassBand)
  const L = a1 - a0
  for (const [s, w, al] of [
    [0.16, 0.14, 0.55],
    [0.42, 0.05, 0.45],
  ] as const) {
    const u0 = a0 + L * s
    const z0 = 0.35
    const z1 = GH - 0.25
    const sh = 0.55
    if (u0 + w + sh > a1) continue
    const pts: Pt[] =
      plane === 'x'
        ? [P(c, u0, z0), P(c, u0 + w, z0), P(c, u0 + w + sh, z1), P(c, u0 + sh, z1)]
        : [P(u0, c, z0), P(u0 + w, c, z0), P(u0 + w + sh, c, z1), P(u0 + sh, c, z1)]
    ctx.globalAlpha = al
    fillQuad(ctx, pts, C.glassHi)
    ctx.globalAlpha = 1
  }
  const fc = C.glassFrame
  const fcl = tint(C.glassFrame, C.night ? 0.05 : 0.25)
  if (plane === 'x') {
    clayBox(ctx, c - 0.04, a0, GH, 0.08, L, 0.06, fc, { r: 1.5, ao: 0, rim: 0.3 })
    clayBox(ctx, c - 0.04, a0, 0, 0.08, L, 0.06, fc, { r: 1, ao: 0, rim: 0 })
  } else {
    clayBox(ctx, a0, c - 0.04, GH, L, 0.08, 0.06, fc, { r: 1.5, ao: 0, rim: 0.3 })
    clayBox(ctx, a0, c - 0.04, 0, L, 0.08, 0.06, fc, { r: 1, ao: 0, rim: 0 })
  }
  const post = (u: number, wdt: number, col: string) =>
    plane === 'x'
      ? clayBox(ctx, c - 0.035, u - wdt / 2, 0, 0.07, wdt, GH + 0.06, col, { r: 1.2, ao: 0, rim: 0.2 })
      : clayBox(ctx, u - wdt / 2, c - 0.035, 0, wdt, 0.07, GH + 0.06, col, { r: 1.2, ao: 0, rim: 0.2 })
  if (n.postA > 0) post(a0 + n.postA / 2, n.postA, n.postA < 0.05 ? fcl : fc)
  if (n.postB > 0) post(a1 - n.postB / 2, n.postB, fc)
  if (n.label) {
    ctx.save()
    toWallY(ctx, c, 1.17)
    ctx.translate(a0 + 0.22, 0)
    ctx.scale(1 / 40, 1 / 40)
    ctx.font = `800 9px ${FONT}`
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillStyle = C.night ? 'rgba(220,230,255,0.6)' : 'rgba(80,104,92,0.75)'
    ctx.fillText(`MEETING ROOM ${n.room + 1}`, 2, 4.8)
    ctx.restore()
  }
}

// ---------------------------------------------------------------- dispatch
export function drawFurnitureStatic(ctx: Ctx, f: Furniture): void {
  switch (f.kind) {
    case 'chair':
      drawChairSeat(ctx, f)
      return
    case 'chairBack':
      drawChairBack(ctx, f)
      return
    case 'desk':
      drawDesk(ctx, f)
      return
    case 'monitor':
      return
    case 'divider':
      drawDivider(ctx, f)
      return
    case 'sofa':
      drawSofa(ctx, f)
      return
    case 'coffeeTable':
      drawCoffeeTable(ctx, f)
      return
    case 'counter':
      drawCounter(ctx, f)
      return
    case 'shelf':
      drawShelf(ctx, f)
      return
    case 'rack':
      drawRack(ctx, f)
      return
    case 'bench':
      drawBench(ctx, f)
      return
    case 'planter':
      drawPlanter(ctx, f)
      return
    case 'credenza':
      drawCredenza(ctx, f)
      return
    case 'plant':
      drawPlant(ctx, f)
      return
    case 'lamp':
      drawFloorLamp(ctx, f)
      return
    case 'pouf':
      drawPouf(ctx, f)
      return
    case 'cooler':
      drawCooler(ctx, f)
      return
    case 'coat':
      drawCoatStand(ctx, f)
      return
    case 'meetTable':
      drawMeetTable(ctx, f)
      return
    case 'glass':
      drawGlass(ctx, f)
      return
  }
}

/** Kinds with moving parts drawn every frame on top of their (possibly cached) static body. */
export function hasDynamic(f: Furniture): boolean {
  return (
    f.kind === 'monitor' ||
    f.kind === 'counter' ||
    f.kind === 'cooler' ||
    f.kind === 'rack' ||
    f.kind === 'meetTable'
  )
}

export function drawFurnitureDynamic(ctx: Ctx, f: Furniture, F: Frame): void {
  switch (f.kind) {
    case 'monitor':
      drawMonitor(ctx, f, F)
      return
    case 'counter':
      drawCounterSteam(ctx, f, F)
      return
    case 'cooler':
      drawCoolerBubble(ctx, f, F)
      return
    case 'rack':
      drawRackLeds(ctx, f, F)
      return
    case 'meetTable':
      drawMeetPuck(ctx, f, F)
      return
    default:
      return
  }
}
