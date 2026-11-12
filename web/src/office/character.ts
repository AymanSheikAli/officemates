// Clay capsule people. A rig (every joint, in iso px around the projected root) is computed once per frame;
// the body drawable and, when seated facing the camera at a table, a separate hands drawable (sorted above
// the table top so typing hands rest on the desk) both read from it, and so do the overlays.

import type { CharFrame, Frame, Rig } from './frame'
import { HX, HY, P } from './iso'
import { clamp, easeInOut, easeOut, lerp, smooth, TAU, wave } from './math'
import { STRIDE } from './motion'
import { clayBall, dark, glowAt, mix, rgba, rrect, tint } from './prims'
import { C } from './theme'

type Ctx = CanvasRenderingContext2D

export const CH = { legH: 8.5, legW: 6.6, legSep: 4.6, bwT: 19, bwB: 24, bh: 21, R: 15.5, armW: 5.8 }
export const CHAR_SCALE = 1.32

/** Share of a gait cycle a foot spends planted on the floor. */
export const GAIT_DUTY = 0.5
/** Body rise over a step (rig px) and how high a swinging foot lifts. */
const BOB = 1.7
const LIFT = 2.6

export const rigPt = (r: Rig, x: number, y: number): [number, number] => [r.ox + x * r.S, r.oy + y * r.S]

/**
 * One foot through the gait cycle. `g` advances by PI per step (see Motion), the right foot runs half a cycle
 * after the left. fwd goes from 1 (ahead, heel strike) to -1 (behind, toe off) in a straight line while the
 * foot is planted, so with the stride amplitude below a planted foot stays put on the floor; then it swings
 * forward on an eased arc with a lift.
 */
export function footAt(g: number, offset: number): { fwd: number; lift: number } {
  let p = (g / TAU + offset) % 1
  if (p < 0) p += 1
  if (p < GAIT_DUTY) return { fwd: 1 - (2 * p) / GAIT_DUTY, lift: 0 }
  const u = (p - GAIT_DUTY) / (1 - GAIT_DUTY)
  return { fwd: -Math.cos(Math.PI * u), lift: Math.sin(Math.PI * u) }
}

/** Body height offset over the gait: highest just after the legs pass, lowest just after a heel strike. */
const bobAt = (g: number): number => -Math.abs(Math.sin(g - 0.3)) * BOB

interface Colors {
  body: string
  skin: string
  hair: string
  pants: string
}

function colorsOf(c: CharFrame): Colors {
  const k = C.charShade
  const { color, skin, hair } = c.look
  return {
    body: k ? mix(color, '#2b2442', k) : color,
    skin: k ? mix(skin, '#2b2442', k * 0.7) : skin,
    hair,
    pants: dark(color, 0.45),
  }
}

export function rigChar(F: Frame, c: CharFrame): Rig {
  const p = c.pose
  const t = F.t
  const idx = c.look.idx
  const cos = Math.cos(p.facing)
  const sin = Math.sin(p.facing)
  let fx = (cos - sin) * HX
  let fy = (cos + sin) * HY
  // Screen px one floor tile covers along the facing: the stride below is measured in it.
  const fl = Math.hypot(fx, fy) || 1
  fx /= fl
  fy /= fl
  const front = (cos + sin) * Math.SQRT1_2
  const side = (cos - sin) * Math.SQRT1_2
  const root = P(p.x, p.y, p.z)
  const S = CHAR_SCALE
  const speed = p.walking ? p.speed : 0
  // Full stride from 30% of cruise speed: the gait settles only in the last moments of a stop.
  const walk = p.walking ? smooth(p.speed / 0.3) : 0
  const g = p.gait
  const sit = p.sit
  const act = c.act
  const sleep = act === 'sleep'
  const breath = sleep ? wave(t, 1 / 3, idx) : wave(t, 0.5, idx * 1.3)
  // Raised-hand bounce, a squash on landing a hop, a little weight shift when standing.
  const bounce = act === 'raise' ? -Math.abs(wave(t, 1.5)) * 1.6 : 0
  const land = p.hop ? Math.max(0, Math.sin(clamp((p.hopU - 0.62) / 0.38, 0, 1) * Math.PI)) : 0
  const bob = bobAt(g) * walk + bounce
  const shift = act === 'stand' ? wave(t, 0.23, idx) * 0.9 : 0
  // The hips sway over whichever foot is planted.
  const cx = -Math.sin(g - 0.3) * 0.55 * walk + shift
  const bodyBottom = lerp(-CH.legH + 2.5, 0.5, sit) + bob + land * 1.2
  const bh = CH.bh * (1 + (sleep ? 0.035 : 0.022) * breath) * (sleep ? 0.96 : 1) * (1 - land * 0.07)
  const bodyTop = bodyBottom - bh
  // Feet: a planted foot travels back exactly as fast as the body moves forward, so it never slides.
  const amp = ((STRIDE * GAIT_DUTY * fl) / S) * walk
  const foot = (s: number, f: { fwd: number; lift: number }): [number, number, number] => [
    s * CH.legSep + fx * amp * f.fwd,
    fy * amp * f.fwd - f.lift * LIFT * walk,
    f.lift * walk,
  ]
  const feet: [[number, number, number], [number, number, number]] = [
    foot(-1, footAt(g, 0)),
    foot(1, footAt(g, 0.5)),
  ]
  // Head follows the body's rise and fall a beat late (secondary motion) and leans into the stride.
  const lean = speed * 1.4
  let hx = cx + side * 1.3 + fx * lean
  let hy = bodyTop - CH.R * 0.5 + (bobAt(g - 0.55) - bobAt(g)) * 0.45 * walk + fy * lean * 0.4
  let tilt = 0
  if (sleep) {
    hx += fx * 2.5
    hy += 3.2 + fy * 1.5
    tilt = 0.22 * (side >= 0 ? 1 : -1)
  }
  if (act === 'listen') {
    const nod = Math.max(0, wave(t, 0.5, idx * 2))
    hy += nod * nod * 1.4
  }
  if (act === 'type') hy += Math.max(0, wave(t, 2, idx)) * 0.35
  if (act === 'read') {
    hy += 1.4
    hx += Math.sin(t * 0.9 + idx) * 0.8
  }
  if (act === 'think') {
    tilt = -0.12 * (side >= 0 ? 1 : -1)
    hy -= 0.6
  }
  if (act === 'raise') hy -= 0.8
  const shL: [number, number] = [cx - CH.bwT / 2 + 1.5, bodyTop + 7.5]
  const shR: [number, number] = [cx + CH.bwT / 2 - 1.5, bodyTop + 7.5]
  const R = CH.R
  const headTop = hy - R
  const fwd = (s: [number, number], k: number, dy: number): [number, number] => [
    s[0] + fx * k,
    s[1] + fy * k + dy,
  ]
  const atTable = sit > 0.98 && !!p.seated
  let hL: [number, number]
  let hR: [number, number]
  if (p.walking) {
    // Arms swing against the legs: the left hand is back while the left foot is ahead.
    const sw = 4.4 * Math.cos(g - 0.15) * walk
    hL = [shL[0] - 1.5 - fx * sw, shL[1] + 10.5 - fy * sw]
    hR = [shR[0] + 1.5 + fx * sw, shR[1] + 10.5 + fy * sw]
  } else if (p.hop) {
    const out = Math.sin(p.hopU * Math.PI)
    hL = [shL[0] - 2 - out * 3, shL[1] + 9 - out * 2]
    hR = [shR[0] + 2 + out * 3, shR[1] + 9 - out * 2]
  } else if (atTable && act === 'type') {
    const tapL = Math.max(0, wave(t, 4, idx)) * 2
    const tapR = Math.max(0, wave(t, 4, idx + Math.PI)) * 2
    hL = fwd([shL[0] + 3, shL[1]], 10.5, 5 - tapL)
    hR = fwd([shR[0] - 3, shR[1]], 10.5, 5 - tapR)
  } else if (atTable && act === 'read') {
    const scroll = Math.max(0, wave(t, 0.6, idx)) * 1.2
    hL = fwd([shL[0] + 2, shL[1]], 8.5, 6.5)
    hR = fwd([shR[0] - 3, shR[1]], 10.5, 5.5 - scroll)
  } else if (atTable) {
    hL = fwd([shL[0] + 2, shL[1]], 8, 7)
    hR = fwd([shR[0] - 2, shR[1]], 8, 7)
  } else {
    const sway = act === 'stand' ? wave(t, 0.23, idx) * 0.8 : 0
    hL = [shL[0] - 1.5 + sway, shL[1] + 11]
    hR = [shR[0] + 1.5 + sway, shR[1] + 11]
  }
  if (act === 'talk') {
    const k = wave(t, 1.5, idx)
    hR = fwd([shR[0] + 1, shR[1]], 5, -3 - 3 * k)
  }
  if (act === 'think') hR = fwd([hx + 3, headTop + R * 1.55], 3, 0)
  if (act === 'raise') {
    const u = clamp(c.actU / 0.35, 0, 1)
    const wob = wave(t, 2) * 1.6
    hR = [lerp(shR[0] + 3, shR[0] + 4 + wob, easeOut(u)), lerp(shR[1] + 9, headTop - 3, easeOut(u))]
  }
  if (act === 'approved') {
    const u = clamp(c.actU / 0.45, 0, 1)
    hR = [lerp(shR[0] + 4, shR[0] + 2, u), lerp(headTop - 3, shR[1] + 9, easeInOut(u))]
  }
  if (act === 'wake') {
    const u = c.actU / 0.85
    const up = Math.sin(Math.PI * clamp(u, 0, 1))
    hL = [cx - 11, lerp(shL[1] + 6, headTop - 2, up)]
    hR = [cx + 11, lerp(shR[1] + 6, headTop - 2, up)]
  }
  return {
    ox: root[0],
    oy: root[1],
    S,
    front,
    side,
    fx,
    fy,
    cx,
    bodyBottom,
    bodyTop,
    hx,
    hy,
    R,
    tilt,
    shL,
    shR,
    hL,
    hR,
    sit,
    walk,
    g,
    bob: bobAt(g) * walk,
    feet,
    sleep,
    headTop,
    splitHands: atTable && front > 0.05 && !p.hop,
    glance: c.glance,
  }
}

export function drawCharBody(ctx: Ctx, F: Frame, c: CharFrame): void {
  const r = c.rig
  if (!r) return
  const col = colorsOf(c)
  if (r.sit < 0.95) {
    const fp = P(c.pose.x, c.pose.y, 0)
    const k = 1 - r.sit
    const S = r.S
    const z = c.pose.z
    ctx.fillStyle = rgba(C.shadow, (C.night ? 0.42 : 0.26) * k)
    ctx.beginPath()
    ctx.ellipse(fp[0], fp[1], (14 - z * 6) * S, (6.5 - z * 3) * S, 0, 0, TAU)
    ctx.fill()
  }
  ctx.save()
  ctx.translate(r.ox, r.oy)
  ctx.scale(r.S, r.S)
  // Hands above the head (raised, stretching) must read from every angle, so they go on top.
  const handsUp = c.act === 'raise' || c.act === 'wake' || (c.act === 'approved' && c.actU < 0.3)
  const armsBehind = r.front < -0.05 && !handsUp
  if (armsBehind && !r.splitHands) drawArms(ctx, r, col)
  drawLegs(ctx, r, col)
  drawTorso(ctx, r, col)
  if (!armsBehind && !r.splitHands && !handsUp) drawArms(ctx, r, col)
  drawHead(ctx, F, c, r, col)
  if (handsUp && !r.splitHands) drawArms(ctx, r, col)
  ctx.restore()
}

export function drawCharHands(ctx: Ctx, c: CharFrame): void {
  const r = c.rig
  if (!r) return
  ctx.save()
  ctx.translate(r.ox, r.oy)
  ctx.scale(r.S, r.S)
  drawArms(ctx, r, colorsOf(c))
  ctx.restore()
}

function drawLegs(ctx: Ctx, r: Rig, col: Colors): void {
  const k = r.sit
  ctx.lineCap = 'round'
  if (k > 0.6) {
    if (r.front < -0.2) return
    for (const s of [-1, 1]) {
      const x0 = r.cx + s * 4.2
      const y0 = r.bodyBottom - 2
      const x1 = x0 + r.fx * 7.5
      const y1 = y0 + r.fy * 7.5 + 3.5
      ctx.strokeStyle = col.pants
      ctx.lineWidth = CH.legW
      ctx.beginPath()
      ctx.moveTo(x0, y0)
      ctx.lineTo(x1, y1)
      ctx.stroke()
      ctx.fillStyle = dark(col.pants, 0.3)
      ctx.beginPath()
      ctx.ellipse(x1 + r.fx * 1.5, y1 + 1.5, 3.6, 2.4, 0, 0, TAU)
      ctx.fill()
    }
    return
  }
  const legTop = r.bodyBottom - 3
  // The nearer foot (lower on screen) is drawn last.
  const order = r.feet[0][1] <= r.feet[1][1] ? [0, 1] : [1, 0]
  for (const i of order) {
    const s = i === 0 ? -1 : 1
    const [fxp, fy0, lift] = r.feet[i] as [number, number, number]
    const fyp = fy0 - k * 6
    const hipX = r.cx + s * CH.legSep * 0.9
    // A swinging leg bends at the knee, forward along the walk.
    const kx = (hipX + fxp) / 2 + r.fx * lift * 2.4
    const ky = (legTop + fyp - 2) / 2 + r.fy * lift * 2.4 - lift * 0.8
    ctx.strokeStyle = col.pants
    ctx.lineWidth = CH.legW
    ctx.beginPath()
    ctx.moveTo(hipX, legTop)
    ctx.quadraticCurveTo(kx, ky, fxp, fyp - 2)
    ctx.stroke()
    ctx.fillStyle = dark(col.pants, 0.32)
    ctx.beginPath()
    ctx.ellipse(fxp + r.fx * 1.2, fyp - 1, 4, 2.6, 0, 0, TAU)
    ctx.fill()
  }
}

function beanPath(ctx: Ctx, cx: number, top: number, bottom: number, wT: number, wB: number): void {
  const hT = wT / 2
  const hB = wB / 2
  const r = Math.min(hB, 7.5)
  ctx.beginPath()
  ctx.moveTo(cx - hT, top + hT)
  ctx.arc(cx, top + hT, hT, Math.PI, 0)
  ctx.bezierCurveTo(cx + hT, top + hT + 5, cx + hB, bottom - r - 5, cx + hB, bottom - r)
  ctx.quadraticCurveTo(cx + hB, bottom, cx + hB - r, bottom)
  ctx.lineTo(cx - hB + r, bottom)
  ctx.quadraticCurveTo(cx - hB, bottom, cx - hB, bottom - r)
  ctx.bezierCurveTo(cx - hB, bottom - r - 5, cx - hT, top + hT + 5, cx - hT, top + hT)
  ctx.closePath()
}

function drawTorso(ctx: Ctx, r: Rig, col: Colors): void {
  const top = r.bodyTop
  const bot = r.bodyBottom
  const cx = r.cx
  beanPath(ctx, cx, top, bot, CH.bwT, CH.bwB)
  const g = ctx.createRadialGradient(cx - 5, top + 6, 1, cx, (top + bot) / 2, CH.bwB * 0.95)
  g.addColorStop(0, tint(col.body, 0.3))
  g.addColorStop(0.55, col.body)
  g.addColorStop(1, dark(col.body, 0.24))
  ctx.fillStyle = g
  ctx.fill()
  ctx.fillStyle = 'rgba(255,255,255,0.22)'
  ctx.beginPath()
  ctx.ellipse(cx - 5, top + 7, 3, 4.5, -0.4, 0, TAU)
  ctx.fill()
  if (r.front > 0.1) {
    ctx.fillStyle = rgba(tint(col.body, 0.35), 0.55 * r.front)
    rrect(ctx, cx + r.side * 5 - 3, top + 11, 6, 5, 2)
    ctx.fill()
  }
  ctx.fillStyle = 'rgba(40,20,30,0.14)'
  ctx.beginPath()
  ctx.ellipse(r.hx, top + 2, 8, 3, 0, 0, TAU)
  ctx.fill()
}

function drawArms(ctx: Ctx, r: Rig, col: Colors): void {
  const arm = (s: [number, number], h: [number, number]) => {
    ctx.lineCap = 'round'
    ctx.strokeStyle = dark(col.body, 0.06)
    ctx.lineWidth = CH.armW
    const mx = (s[0] + h[0]) / 2 + (h[0] < s[0] ? -1.5 : 1.5)
    const my = (s[1] + h[1]) / 2 + 1.5
    ctx.beginPath()
    ctx.moveTo(s[0], s[1])
    ctx.quadraticCurveTo(mx, my, h[0], h[1])
    ctx.stroke()
    clayBall(ctx, h[0], h[1], 3.3, col.skin, { hi: 0.2, lo: 0.15 })
  }
  arm(r.shL, r.hL)
  arm(r.shR, r.hR)
}

function drawHead(ctx: Ctx, F: Frame, c: CharFrame, r: Rig, col: Colors): void {
  const acc = c.look.acc
  const R = r.R
  const hx = r.hx
  const hy = r.hy
  const t = F.t
  const idx = c.look.idx
  ctx.save()
  ctx.translate(hx, hy)
  ctx.rotate(r.tilt)
  ctx.translate(-hx, -hy)
  if (r.front < 0.2) {
    for (const s of [-1, 1]) {
      ctx.fillStyle = dark(col.skin, 0.08)
      ctx.beginPath()
      ctx.ellipse(hx + s * (R - 0.5) - r.side * 2, hy + 2, 3, 4, 0, 0, TAU)
      ctx.fill()
    }
  }
  clayBall(ctx, hx, hy, R, col.skin, { hi: 0.22, lo: 0.16 })
  if (acc !== 'beanie' && acc !== 'cap') {
    ctx.save()
    ctx.beginPath()
    ctx.arc(hx, hy, R + 0.4, 0, TAU)
    ctx.clip()
    const back = r.front < 0
    const hcx = hx - r.side * (back ? 1 : 3.5)
    const hcy = hy - R * (back ? 0.3 : 0.72) - (acc === 'beret' ? 1 : 0)
    const hg = ctx.createRadialGradient(hcx - 4, hcy - 5, 1, hcx, hcy, R * 1.3)
    hg.addColorStop(0, tint(col.hair, 0.22))
    hg.addColorStop(1, dark(col.hair, 0.1))
    ctx.fillStyle = hg
    ctx.beginPath()
    ctx.ellipse(hcx, hcy, R * 1.12, R * (back ? 1.0 : 0.82), r.side * 0.3, 0, TAU)
    ctx.fill()
    ctx.restore()
  }
  // face
  const fa = smooth((r.front + 0.18) / 0.45)
  if (fa > 0.01) {
    ctx.globalAlpha *= fa
    const look = c.act === 'raise' || c.act === 'think' ? -1.2 : c.act === 'read' ? 1 : 0
    const ex = hx + r.side * R * 0.4 + (c.act === 'read' ? Math.sin(t * 0.9 + idx) * 0.6 : 0) + r.glance * 1.7
    const ey = hy + R * 0.16
    const sp = R * 0.33 * (1 - Math.abs(r.side) * 0.28)
    const blinkPh = (t + idx * 1.37) % 3.5
    const blink = blinkPh < 0.12
    ctx.fillStyle = 'rgba(236,112,104,0.30)'
    ctx.beginPath()
    ctx.ellipse(ex - sp - 2.4, ey + 5, 3.4, 2.1, 0, 0, TAU)
    ctx.ellipse(ex + sp + 2.4, ey + 5, 3.4, 2.1, 0, 0, TAU)
    ctx.fill()
    ctx.fillStyle = '#2f2220'
    ctx.strokeStyle = '#2f2220'
    ctx.lineWidth = 1.4
    ctx.lineCap = 'round'
    if (r.sleep || blink || c.act === 'wake') {
      for (const s of [-1, 1]) {
        ctx.beginPath()
        ctx.arc(ex + s * sp, ey - 0.5, 2.1, 0.15 * Math.PI, 0.85 * Math.PI)
        ctx.stroke()
      }
    } else {
      for (const s of [-1, 1]) {
        ctx.beginPath()
        ctx.ellipse(ex + s * sp, ey + look, 2.1, 2.5, 0, 0, TAU)
        ctx.fill()
      }
      ctx.fillStyle = '#ffffff'
      for (const s of [-1, 1]) {
        ctx.beginPath()
        ctx.arc(ex + s * sp + 0.7, ey - 0.8 + look, 0.7, 0, TAU)
        ctx.fill()
      }
    }
    ctx.fillStyle = '#7a3a33'
    if (c.act === 'talk') {
      const o = 0.8 + 1.8 * Math.abs(wave(t, 4.5))
      ctx.beginPath()
      ctx.ellipse(ex, ey + 6.2, 2.4, o, 0, 0, TAU)
      ctx.fill()
    } else if (c.act === 'wake') {
      ctx.beginPath()
      ctx.ellipse(ex, ey + 6, 2.2, 2.6, 0, 0, TAU)
      ctx.fill()
    } else if (!r.sleep) {
      ctx.strokeStyle = '#7a3a33'
      ctx.lineWidth = 1.3
      ctx.beginPath()
      if (c.act === 'raise') ctx.arc(ex, ey + 6.2, 1.6, 1.15 * Math.PI, 1.85 * Math.PI)
      else ctx.arc(ex, ey + 4.6, 2.2, 0.2 * Math.PI, 0.8 * Math.PI)
      ctx.stroke()
    }
    if (acc === 'glasses') {
      ctx.strokeStyle = '#3a2a26'
      ctx.lineWidth = 1.3
      for (const s of [-1, 1]) {
        ctx.beginPath()
        ctx.arc(ex + s * sp, ey, 4.4, 0, TAU)
        ctx.stroke()
      }
      ctx.beginPath()
      ctx.moveTo(ex - sp + 4.4, ey - 0.5)
      ctx.lineTo(ex + sp - 4.4, ey - 0.5)
      ctx.stroke()
      ctx.fillStyle = 'rgba(255,255,255,0.25)'
      for (const s of [-1, 1]) {
        ctx.beginPath()
        ctx.arc(ex + s * sp - 1.4, ey - 1.6, 1.3, 0, TAU)
        ctx.fill()
      }
    }
    ctx.globalAlpha /= fa
  }
  drawAccessory(ctx, c, r, col)
  if (C.night && c.atDesk && c.act !== 'sleep') {
    ctx.save()
    ctx.beginPath()
    ctx.arc(hx, hy, R, 0, TAU)
    ctx.clip()
    glowAt(ctx, hx + r.fx * R * 0.9, hy + r.fy * R * 0.6 + 2, R * 1.4, mix(C.glow, c.look.color, 0.25), 0.34)
    ctx.restore()
  }
  ctx.restore()
}

function drawAccessory(ctx: Ctx, c: CharFrame, r: Rig, col: Colors): void {
  const R = r.R
  const hx = r.hx
  const hy = r.hy
  switch (c.look.acc) {
    case 'tuft':
      ctx.strokeStyle = col.hair
      ctx.lineWidth = 3.2
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(hx - r.side * 2, hy - R + 1.5)
      ctx.bezierCurveTo(hx - 1, hy - R - 7, hx + 7, hy - R - 6, hx + 4, hy - R - 1.5)
      ctx.stroke()
      return
    case 'beret': {
      const bx = hx - r.side * 2 + 2.5
      const by = hy - R * 0.78
      const g = ctx.createRadialGradient(bx - 4, by - 3, 1, bx, by, R)
      g.addColorStop(0, '#7e5a93')
      g.addColorStop(1, '#4b2f5c')
      ctx.fillStyle = g
      ctx.beginPath()
      ctx.ellipse(bx, by, R * 0.98, R * 0.42, -0.18, 0, TAU)
      ctx.fill()
      ctx.fillStyle = '#4b2f5c'
      ctx.beginPath()
      ctx.arc(bx + 1, by - R * 0.42, 1.8, 0, TAU)
      ctx.fill()
      return
    }
    case 'beanie': {
      ctx.save()
      ctx.beginPath()
      ctx.arc(hx, hy, R + 1.2, 0, TAU)
      ctx.clip()
      const bg = ctx.createRadialGradient(hx - 5, hy - R * 0.9, 1, hx, hy - R * 0.4, R * 1.3)
      bg.addColorStop(0, '#ec8a70')
      bg.addColorStop(1, '#bd5a45')
      ctx.fillStyle = bg
      const by = hy - R * (r.front < 0 ? 0.35 : 0.55)
      ctx.beginPath()
      ctx.ellipse(hx - r.side * 2, by, R * 1.2, R * 0.85, 0, 0, TAU)
      ctx.fill()
      ctx.fillStyle = 'rgba(255,255,255,0.18)'
      ctx.beginPath()
      ctx.ellipse(hx - r.side * 2, by + R * 0.72, R * 1.2, R * 0.16, 0, 0, TAU)
      ctx.fill()
      ctx.restore()
      clayBall(ctx, hx - r.side * 2, hy - R - 2.5, 4.2, '#fbf1e4', { hi: 0.1 })
      return
    }
    case 'cap': {
      ctx.save()
      ctx.beginPath()
      ctx.arc(hx, hy, R + 1.2, 0, TAU)
      ctx.clip()
      const g = ctx.createRadialGradient(hx - 5, hy - R * 0.9, 1, hx, hy - R * 0.4, R * 1.3)
      g.addColorStop(0, '#6f9fd8')
      g.addColorStop(1, '#3e6aa6')
      ctx.fillStyle = g
      ctx.beginPath()
      ctx.ellipse(hx - r.side * 1.5, hy - R * 0.62, R * 1.15, R * 0.75, 0, 0, TAU)
      ctx.fill()
      ctx.restore()
      if (r.front > -0.3) {
        ctx.fillStyle = '#2f5a92'
        ctx.beginPath()
        ctx.ellipse(
          hx + r.fx * R * 0.7,
          hy - R * 0.32 + r.fy * 3,
          R * 0.75,
          R * 0.24,
          Math.atan2(r.fy, r.fx) * 0.3,
          0,
          TAU,
        )
        ctx.fill()
      }
      return
    }
    case 'bun':
      clayBall(ctx, hx - r.side * 3, hy - R - 1.5, 6, col.hair, { hi: 0.18, lo: 0.2 })
      return
    case 'headphones': {
      ctx.strokeStyle = '#2f2b33'
      ctx.lineWidth = 3
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.ellipse(hx - r.side * 1.5, hy - 1, R + 1.6, R + 1.2, 0, Math.PI * 1.05, Math.PI * 1.95)
      ctx.stroke()
      for (const s of [-1, 1]) {
        const vis = s * r.side < 0.55 || r.front < 0
        if (!vis) continue
        const cx = hx + s * (R - 1) - r.side * 2.5
        const cy = hy + 1
        ctx.fillStyle = '#2f2b33'
        rrect(ctx, cx - 3.6, cy - 6, 7.2, 12, 3.6)
        ctx.fill()
        ctx.fillStyle = dark(c.look.color, 0.1)
        rrect(ctx, cx - 2.2, cy - 4.4, 4.4, 8.8, 2.2)
        ctx.fill()
      }
      return
    }
    default:
      return
  }
}
