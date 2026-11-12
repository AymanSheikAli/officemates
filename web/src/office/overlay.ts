// Screen-space overlay drawn in CSS px on top of the world: name tags (with the status note), tool chips,
// speech bubbles, thinking dots, zzz, flying envelopes, meeting room and huddle badges, and the layout of the
// DOM approval cards (positioned by the renderer).
//
// Placement is stateful. Every label keeps the spot it had last frame unless that spot became bad or a much
// better one exists (hysteresis), and its drawn position glides to a new spot on a critically damped spring,
// so labels never jump. Items are placed in a fixed priority order (approval cards, the selected agent, speech
// bubbles, huddle badges, then name tags by agent id), page chrome is a hard obstacle, and approval cards never
// overlap each other: when they cannot all sit next to their agents they collapse into one queue card.
// Text only ever goes through fillText.

import { rigPt } from './character'
import type {
  Bubble,
  CardState,
  CharFrame,
  ChipState,
  EnvelopeFrame,
  Frame,
  HuddleFrame,
  RoomFrame,
} from './frame'
import { P, WALL_H } from './iso'
import type { Layout } from './layout'
import { clamp, easeBack, easeInOut, easeOut, TAU, wave } from './math'
import { dark, ellipsize, FONT, glowAt, MONO, rgba, rrect, textW, wrapText } from './prims'
import { C } from './theme'

type Ctx = CanvasRenderingContext2D

export interface View {
  s: number
  ox: number
  oy: number
}

export interface Rect {
  x0: number
  x1: number
  y0: number
  y1: number
}

export interface OverlayEnv {
  view: View
  vw: number
  vh: number
  /** Screen px covered by panels; labels and cards stay out of them. */
  inset: { top: number; right: number; bottom: number; left: number }
  /** Page chrome over the canvas (HUD pills, toolbar, banners, legend, toasts, inspector), in canvas px. */
  chrome: readonly Rect[]
  /** Phone layout: approval cards dock at the top of the screen instead of floating over the scene. */
  narrow: boolean
  /** Measured size of a DOM approval card at scale 1, if it exists yet. */
  cardSize(key: string): { w: number; h: number } | null
  vendorLabel(vendor: string): string
}

export interface CardPlacement {
  /** DOM element key: the approval's key, or 'queue' for the shared queue card. */
  key: string
  agentId: string
  card: CardState
  /** Centre x and anchor y in CSS px (bottom edge for tail 'down' and docked cards, top edge for 'up'). */
  x: number
  y: number
  k: number
  /** Where the tail points (agent head x). */
  tailX: number
  /** 'down': the card floats above the agent; 'up': below its feet; 'none': docked at the top. */
  tail: 'down' | 'up' | 'none'
  /** Lower stacking layer, quieter look: nothing to decide. */
  quiet: boolean
  /** Shared queue card: which approval of how many. */
  queue: { index: number; count: number } | null
}

export interface Hit {
  kind: 'agent' | 'room'
  id: string
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface OverlayResult {
  cards: CardPlacement[]
  hits: Hit[]
  /** Height of the docked card band under the HUD (phones), 0 when nothing is docked. */
  dock: number
}

const CHIP_COL: Record<string, string> = {
  bash: '#5f9a6a',
  edit: '#d0795a',
  read: '#8a7cc0',
  search: '#5b86c4',
  web: '#3f9bb0',
  tool: '#9a6cc0',
  message: '#d26f95',
  think: '#8f7f72',
  wait: '#8b98a9',
}

const toScreen = (v: View, ix: number, iy: number): [number, number] => [ix * v.s + v.ox, iy * v.s + v.oy]

const area = (r: Rect, o: Rect): number =>
  Math.max(0, Math.min(r.x1, o.x1) - Math.max(r.x0, o.x0)) *
  Math.max(0, Math.min(r.y1, o.y1) - Math.max(r.y0, o.y0))

function iconGlyph(ctx: Ctx, kind: string, x: number, y: number, s: number): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(s, s)
  ctx.fillStyle = '#fff'
  ctx.strokeStyle = '#fff'
  ctx.lineWidth = 1.5
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  switch (kind) {
    case 'bash':
      ctx.moveTo(-2, -3.2)
      ctx.lineTo(3.2, 0)
      ctx.lineTo(-2, 3.2)
      ctx.closePath()
      ctx.fill()
      break
    case 'edit':
      ctx.moveTo(-3, 3)
      ctx.lineTo(-2.4, 0.8)
      ctx.lineTo(1.8, -3.4)
      ctx.lineTo(3.4, -1.8)
      ctx.lineTo(-0.8, 2.4)
      ctx.closePath()
      ctx.stroke()
      break
    case 'search':
      ctx.arc(-0.7, -0.7, 2.3, 0, TAU)
      ctx.moveTo(1, 1)
      ctx.lineTo(3.2, 3.2)
      ctx.stroke()
      break
    case 'read':
      ctx.moveTo(-3.4, -2.4)
      ctx.lineTo(-0.2, -1.6)
      ctx.lineTo(-0.2, 2.8)
      ctx.lineTo(-3.4, 2)
      ctx.closePath()
      ctx.moveTo(3.4, -2.4)
      ctx.lineTo(0.2, -1.6)
      ctx.lineTo(0.2, 2.8)
      ctx.lineTo(3.4, 2)
      ctx.closePath()
      ctx.stroke()
      break
    case 'web':
      ctx.arc(0, 0, 3, 0, TAU)
      ctx.moveTo(-3, 0)
      ctx.lineTo(3, 0)
      ctx.moveTo(0, -3)
      ctx.quadraticCurveTo(2, 0, 0, 3)
      ctx.quadraticCurveTo(-2, 0, 0, -3)
      ctx.stroke()
      break
    case 'message':
      ctx.rect(-3.4, -2.4, 6.8, 4.8)
      ctx.moveTo(-3.4, -2.4)
      ctx.lineTo(0, 0.4)
      ctx.lineTo(3.4, -2.4)
      ctx.stroke()
      break
    case 'wait':
      // a small clock
      ctx.arc(0, 0, 3.1, 0, TAU)
      ctx.moveTo(0, -1.8)
      ctx.lineTo(0, 0)
      ctx.lineTo(1.5, 0.9)
      ctx.stroke()
      break
    default:
      // tool: a little gear
      ctx.arc(0, 0, 1.4, 0, TAU)
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * TAU
        ctx.moveTo(Math.cos(a) * 2.2, Math.sin(a) * 2.2)
        ctx.lineTo(Math.cos(a) * 3.4, Math.sin(a) * 3.4)
      }
      ctx.stroke()
  }
  ctx.restore()
}

// ---------------------------------------------------------------- measured parts
interface TagSize {
  w: number
  h: number
  fN: string
  fV: string
  fNote: string
  name: string
  vendor: string
  note: string | null
  /** Name-only pill (crowded offices, far zoom). */
  pill: boolean
}

function tagSize(
  ctx: Ctx,
  name0: string,
  vendor: string,
  note0: string | null,
  k: number,
  pill: boolean,
): TagSize {
  const fN = `760 ${(11.5 * k).toFixed(2)}px ${FONT}`
  const fV = `600 ${(8.6 * k).toFixed(2)}px ${MONO}`
  const fNote = `italic 600 ${(9 * k).toFixed(2)}px ${FONT}`
  const name = ellipsize(ctx, fN, name0, (pill ? 120 : 150) * k)
  if (pill)
    return { w: textW(ctx, fN, name) + 26 * k, h: 19 * k, fN, fV, fNote, name, vendor, note: null, pill }
  const note = note0 ? ellipsize(ctx, fNote, note0, 170 * k) : null
  const wN = textW(ctx, fN, name) + 11 * k
  const wV = textW(ctx, fV, vendor)
  const wNote = note ? textW(ctx, fNote, note) + 4 * k : 0
  return {
    w: Math.max(wN, wV, wNote) + 16 * k,
    h: (note ? 44 : 31) * k,
    fN,
    fV,
    fNote,
    name,
    vendor,
    note,
    pill,
  }
}

function drawTag(
  ctx: Ctx,
  c: CharFrame,
  s: TagSize,
  cx: number,
  bottom: number,
  k: number,
  tailX: number,
  pulse: { u: number; col: string } | null,
  /** Drawn size: eases toward s.w / s.h when the content changes, so the tag grows instead of popping. */
  w: number,
  h: number,
): void {
  const x = cx - w / 2
  const y = bottom - h
  const r = (s.pill ? 9.5 : 9) * k
  ctx.save()
  if (pulse) {
    // a letter just landed: a little bump and a flash of the envelope's colour
    const b = Math.sin(Math.PI * pulse.u)
    ctx.translate(cx, bottom)
    ctx.scale(1 + 0.1 * b, 1 + 0.1 * b)
    ctx.translate(-cx, -bottom)
  }
  ctx.fillStyle = C.night ? 'rgba(0,0,0,0.28)' : 'rgba(110,78,50,0.14)'
  rrect(ctx, x, y + 2 * k, w, h, r)
  ctx.fill()
  ctx.fillStyle = C.tagBg
  rrect(ctx, x, y, w, h, r)
  ctx.fill()
  ctx.strokeStyle = c.selected ? rgba(c.look.color, 0.95) : C.tagLine
  ctx.lineWidth = c.selected ? 2 : 1
  ctx.stroke()
  if (pulse) {
    ctx.strokeStyle = rgba(pulse.col, 0.9 * Math.sin(Math.PI * pulse.u))
    ctx.lineWidth = 2.4 * k
    rrect(ctx, x - 1.5 * k, y - 1.5 * k, w + 3 * k, h + 3 * k, r + 1.5 * k)
    ctx.stroke()
  }
  const tx = clamp(tailX, x + 10 * k, x + w - 10 * k)
  ctx.beginPath()
  ctx.moveTo(tx - 4 * k, bottom - 0.5)
  ctx.lineTo(tx, bottom + 4 * k)
  ctx.lineTo(tx + 4 * k, bottom - 0.5)
  ctx.closePath()
  ctx.fillStyle = C.tagBg
  ctx.fill()
  // contents are clipped to the box while it grows or shrinks
  ctx.save()
  rrect(ctx, x, y, w, h, r)
  ctx.clip()
  const lx = x + 8 * k
  const pill = s.pill || h < 24 * k
  ctx.fillStyle = c.look.color
  ctx.beginPath()
  ctx.arc(lx + 3.2 * k, pill ? y + h / 2 : y + 10.5 * k, 3.4 * k, 0, TAU)
  ctx.fill()
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.font = s.fN
  ctx.fillStyle = C.tagInk
  ctx.fillText(s.name, lx + 9.5 * k, pill ? y + h / 2 + 0.5 : y + 11 * k)
  if (!pill) {
    ctx.font = s.fV
    ctx.fillStyle = C.tagSub
    ctx.fillText(s.vendor, lx, y + 22.5 * k)
  }
  const noteA = clamp((h - 31 * k) / (13 * k), 0, 1)
  if (s.note && noteA > 0.01) {
    const a0 = ctx.globalAlpha
    ctx.globalAlpha = a0 * noteA
    ctx.strokeStyle = C.tagLine
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(x + 6 * k, y + 30.5 * k)
    ctx.lineTo(x + w - 6 * k, y + 30.5 * k)
    ctx.stroke()
    ctx.font = s.fNote
    ctx.fillStyle = C.night ? '#d9cfe6' : '#7a6a5c'
    ctx.fillText(s.note, lx, y + 37.5 * k)
    ctx.globalAlpha = a0
  }
  ctx.restore()
  ctx.restore()
}

function chipFont(k: number): string {
  return `600 ${(10.4 * k).toFixed(2)}px ${MONO}`
}

function chipText(ctx: Ctx, label: string, k: number): string {
  return ellipsize(ctx, chipFont(k), label, 190 * k)
}

function chipW(ctx: Ctx, label: string, k: number): number {
  return textW(ctx, chipFont(k), chipText(ctx, label, k)) + 30 * k
}

function drawChip(
  ctx: Ctx,
  kind: string,
  label: string,
  cx: number,
  bottom: number,
  k: number,
  alpha: number,
  dy: number,
): void {
  if (alpha <= 0.01) return
  const text = chipText(ctx, label, k)
  const w = textW(ctx, chipFont(k), text) + 30 * k
  const h = 19 * k
  const x = cx - w / 2
  const y = bottom - h + dy
  const col = CHIP_COL[kind] ?? '#888888'
  const a0 = ctx.globalAlpha
  ctx.globalAlpha = a0 * alpha
  ctx.fillStyle = C.chipBg
  rrect(ctx, x, y, w, h, h / 2)
  ctx.fill()
  ctx.strokeStyle = rgba(col, 0.45)
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.fillStyle = col
  ctx.beginPath()
  ctx.arc(x + 9.5 * k, y + h / 2, 6.6 * k, 0, TAU)
  ctx.fill()
  iconGlyph(ctx, kind, x + 9.5 * k, y + h / 2, k)
  ctx.font = chipFont(k)
  ctx.fillStyle = C.chipInk
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillText(text, x + 20.5 * k, y + h / 2 + 0.5)
  ctx.globalAlpha = a0
}

function drawChipState(
  ctx: Ctx,
  chip: ChipState,
  cx: number,
  bottom: number,
  k: number,
  alpha: number,
): void {
  const tr = 0.3
  if (chip.prev && chip.u < tr) {
    const e = easeOut(chip.u / tr)
    drawChip(ctx, chip.prev.kind, chip.prev.label, cx, bottom, k, alpha * (1 - e), -6 * k * e)
    drawChip(ctx, chip.cur.kind, chip.cur.label, cx, bottom, k, alpha * e, 6 * k * (1 - e))
  } else drawChip(ctx, chip.cur.kind, chip.cur.label, cx, bottom, k, alpha * clamp(chip.u / 0.2, 0, 1), 0)
}

interface BubbleSize {
  w: number
  h: number
  lines: string[]
  f: string
  fh: string
  head: string
  label: string | null
  att: { name: string; version: number } | null
  /** 0..1 how far the attachment row has grown in (the bubble's height eases with it). */
  attU: number
  fa: string
}

function bubbleSize(
  ctx: Ctx,
  b: Bubble,
  k: number,
  t: number,
  head: string,
  label: string | null,
): BubbleSize {
  const f = `650 ${(12.4 * k).toFixed(2)}px ${FONT}`
  const fh = `800 ${(9.4 * k).toFixed(2)}px ${FONT}`
  const lines = wrapText(ctx, f, b.text, 190 * k, 3)
  const lw = Math.max(0, ...lines.map((l) => textW(ctx, f, l)))
  const headTxt = ellipsize(ctx, fh, head, 150 * k)
  const hw = textW(ctx, fh, headTxt) + (label ? textW(ctx, fh, label) + 10 * k : 0)
  const att = b.artifact && t >= (b.artT ?? b.t0) ? b.artifact : null
  const attU = att ? easeOut((t - (b.artT ?? b.t0)) / 0.3) : 0
  const fa = `650 ${(10.6 * k).toFixed(2)}px ${MONO}`
  const aw = att ? textW(ctx, fa, ellipsize(ctx, fa, att.name, 170 * k)) + 66 * k : 0
  return {
    w: Math.max(lw + 30 * k, hw + 30 * k, aw + 22 * k),
    h: 18 * k + lines.length * 16 * k + 10 * k + 32 * k * attU,
    lines,
    f,
    fh,
    head: headTxt,
    label,
    att,
    attU,
    fa,
  }
}

/** Pop-in scale and alpha of a bubble at t. */
function bubblePop(b: Bubble, t: number): { sc: number; al: number } {
  const u = t - b.t0
  const out = t - b.t1
  let sc = easeBack(u / 0.3)
  let al = clamp(u / 0.12, 0, 1)
  if (out > 0) {
    sc *= 1 - 0.2 * clamp(out / 0.22, 0, 1)
    al *= 1 - clamp(out / 0.22, 0, 1)
  }
  return { sc, al }
}

/**
 * A speech bubble whose bottom edge is at `bottom`, centred on cx. The tail always points at the speaker's
 * head (hx, hy); the speaker's colour bar and name sit inside, so it reads even when it had to move aside.
 */
function drawBubble(
  ctx: Ctx,
  b: Bubble,
  s: BubbleSize,
  t: number,
  cx: number,
  bottom: number,
  k: number,
  head: [number, number],
  color: string,
  leader: number,
): void {
  const { sc, al } = bubblePop(b, t)
  if (al <= 0.01) return
  const x = cx - s.w / 2
  const y = bottom - s.h
  const tailX = clamp(head[0], x + 14 * k, x + s.w - 14 * k)
  const tip: [number, number] = [tailX + (head[0] > tailX ? 2 : head[0] < tailX ? -2 : 0) * k, bottom + 7 * k]
  ctx.save()
  ctx.globalAlpha *= al
  if (leader > 0.01) {
    // the bubble had to move away from the head: a short line takes the tail the rest of the way
    ctx.save()
    ctx.globalAlpha *= leader * 0.9
    ctx.strokeStyle = color
    ctx.lineWidth = 1.6 * k
    ctx.lineCap = 'round'
    ctx.setLineDash([2.5 * k, 3 * k])
    ctx.beginPath()
    ctx.moveTo(tip[0], tip[1])
    ctx.lineTo(head[0], head[1] - 2)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(head[0], head[1] - 2, 2 * k, 0, TAU)
    ctx.fill()
    ctx.restore()
  }
  ctx.translate(tailX, bottom + 6 * k)
  ctx.scale(sc, sc)
  ctx.translate(-tailX, -(bottom + 6 * k))
  ctx.fillStyle = C.night ? 'rgba(0,0,0,0.30)' : 'rgba(110,78,50,0.16)'
  rrect(ctx, x, y + 3 * k, s.w, s.h, 12 * k)
  ctx.fill()
  ctx.fillStyle = b.kind === 'operator' ? (C.night ? '#fff4dc' : '#fff7e6') : C.bubble
  rrect(ctx, x, y, s.w, s.h, 12 * k)
  ctx.fill()
  ctx.beginPath()
  ctx.moveTo(tailX - 6 * k, bottom - 1)
  ctx.quadraticCurveTo(tailX - 1 * k, bottom + 2 * k, tip[0], tip[1])
  ctx.quadraticCurveTo(tailX + 3 * k, bottom + 2 * k, tailX + 7 * k, bottom - 1)
  ctx.closePath()
  ctx.fill()
  if (b.kind === 'operator' || b.kind === 'system') {
    ctx.strokeStyle = b.kind === 'operator' ? '#e0a23a' : '#9aa7b8'
    ctx.lineWidth = 1.4 * k
    rrect(ctx, x, y, s.w, s.h, 12 * k)
    ctx.stroke()
  }
  // speaker's colour bar
  ctx.fillStyle = color
  rrect(ctx, x + 6 * k, y + 7 * k, 3.4 * k, s.h - 14 * k - 32 * k * s.attU, 1.7 * k)
  ctx.fill()
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.font = s.fh
  ctx.fillStyle = C.night ? dark(color, 0.12) : dark(color, 0.38)
  ctx.fillText(s.head, x + 15 * k, y + 11.5 * k)
  if (s.label) {
    ctx.fillStyle = b.kind === 'operator' ? '#c4861b' : '#6d7a8c'
    ctx.fillText(s.label, x + 15 * k + textW(ctx, s.fh, s.head) + 8 * k, y + 11.5 * k)
  }
  ctx.font = s.f
  ctx.fillStyle = C.bubbleInk
  for (const [i, l] of s.lines.entries()) ctx.fillText(l, x + 15 * k, y + 27 * k + i * 16 * k)
  if (s.att && s.attU > 0.02) {
    const e = easeBack((t - (b.artT ?? b.t0)) / 0.35)
    const ay = y + s.h - 34 * k
    const ax = x + 8 * k
    const aw = s.w - 16 * k
    ctx.save()
    ctx.translate(ax + aw / 2, ay + 13 * k)
    ctx.scale(e, e)
    ctx.translate(-(ax + aw / 2), -(ay + 13 * k))
    ctx.fillStyle = C.night ? '#efe6da' : '#f4ede2'
    rrect(ctx, ax, ay, aw, 26 * k, 8 * k)
    ctx.fill()
    ctx.fillStyle = '#7fa784'
    rrect(ctx, ax + 6 * k, ay + 5 * k, 12 * k, 16 * k, 2.5 * k)
    ctx.fill()
    ctx.fillStyle = 'rgba(255,255,255,0.85)'
    for (let i = 0; i < 3; i++) ctx.fillRect(ax + 8.6 * k, ay + (9 + i * 3.4) * k, 6.6 * k, 1.3 * k)
    ctx.font = s.fa
    ctx.fillStyle = '#3a2e27'
    ctx.fillText(ellipsize(ctx, s.fa, s.att.name, 170 * k), ax + 24 * k, ay + 13.5 * k)
    ctx.fillStyle = '#6c9a70'
    rrect(ctx, ax + aw - 30 * k, ay + 6 * k, 24 * k, 14 * k, 7 * k)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.font = `800 ${(9 * k).toFixed(2)}px ${FONT}`
    ctx.fillText(`v${s.att.version}`, ax + aw - 25 * k, ay + 13.5 * k)
    ctx.restore()
  }
  ctx.restore()
}

function drawDots(ctx: Ctx, t: number, cx: number, bottom: number, k: number, alpha: number): void {
  if (alpha <= 0.01) return
  const w = 38 * k
  const h = 19 * k
  const x = cx - w / 2
  const y = bottom - h
  const a0 = ctx.globalAlpha
  ctx.globalAlpha = a0 * alpha
  ctx.fillStyle = C.bubble
  rrect(ctx, x, y, w, h, h / 2)
  ctx.fill()
  ctx.beginPath()
  ctx.arc(cx - 2 * k, bottom + 3 * k, 2.6 * k, 0, TAU)
  ctx.arc(cx - 6 * k, bottom + 8 * k, 1.5 * k, 0, TAU)
  ctx.fill()
  for (let i = 0; i < 3; i++) {
    const j = Math.max(0, Math.sin(t * TAU * 1.5 - i * 0.9)) * 3 * k
    ctx.fillStyle = '#8f7f72'
    ctx.beginPath()
    ctx.arc(cx + (i - 1) * 8.5 * k, y + h / 2 - j, 2.5 * k, 0, TAU)
    ctx.fill()
  }
  ctx.globalAlpha = a0
}

/** Rising z's beside the head, on the side of the name tag that is free. */
function drawZzz(ctx: Ctx, t: number, x: number, y: number, side: number, k: number, idx: number): void {
  for (let i = 0; i < 3; i++) {
    const p = (t * 0.5 + i / 3 + idx * 0.1) % 1
    const al = Math.sin(p * Math.PI)
    ctx.globalAlpha = al * 0.95
    ctx.font = `850 ${((13 + p * 10) * k).toFixed(2)}px ${FONT}`
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    ctx.lineWidth = 3.2 * k
    ctx.lineJoin = 'round'
    ctx.strokeStyle = C.night ? 'rgba(20,16,32,0.6)' : 'rgba(255,252,246,0.9)'
    const zx = x + side * (p * 18 + Math.sin(p * 6) * 3) * k
    const zy = y - p * 30 * k
    ctx.strokeText('z', zx, zy)
    ctx.fillStyle = C.night ? '#d9d2f5' : '#8a7fae'
    ctx.fillText('z', zx, zy)
  }
  ctx.globalAlpha = 1
  ctx.textAlign = 'left'
}

// ---------------------------------------------------------------- envelopes
function drawEnvelope(
  ctx: Ctx,
  e: EnvelopeFrame,
  s0: [number, number],
  s1: [number, number],
  apex: number,
  k: number,
): void {
  const c: [number, number] = [(s0[0] + s1[0]) / 2, 2 * apex - (s0[1] + s1[1]) / 2]
  const bez = (u: number): [number, number] => [
    (1 - u) * (1 - u) * s0[0] + 2 * (1 - u) * u * c[0] + u * u * s1[0],
    (1 - u) * (1 - u) * s0[1] + 2 * (1 - u) * u * c[1] + u * u * s1[1],
  ]
  const ue = easeInOut(e.u)
  const trailCol = envelopeColor(e)
  ctx.save()
  ctx.setLineDash([4 * k, 5 * k])
  ctx.lineCap = 'round'
  ctx.lineWidth = 1.6 * k
  ctx.strokeStyle = rgba(trailCol, C.night ? 0.75 : 0.65)
  ctx.globalAlpha = e.after > 0 ? 1 - clamp(e.after / 0.5, 0, 1) : 1
  ctx.beginPath()
  const tail = Math.max(0, ue - 0.35)
  for (let i = 0; i <= 24; i++) {
    const p = bez(tail + ((ue - tail) * i) / 24)
    if (i) ctx.lineTo(p[0], p[1])
    else ctx.moveTo(p[0], p[1])
  }
  ctx.stroke()
  ctx.restore()
  if (e.after >= 0) {
    const u = clamp(e.after / 0.5, 0, 1)
    ctx.strokeStyle = rgba(trailCol, 1 - u)
    ctx.lineWidth = 2 * k
    ctx.beginPath()
    ctx.arc(s1[0], s1[1], (6 + u * 22) * k, Math.PI, TAU)
    ctx.stroke()
    for (let i = 0; i < 5; i++) {
      const ang = -Math.PI / 2 + (i - 2) * 0.5
      const r0 = (12 + u * 10) * k
      const r1 = r0 + 6 * k * (1 - u)
      ctx.beginPath()
      ctx.moveTo(s1[0] + Math.cos(ang) * r0, s1[1] + Math.sin(ang) * r0)
      ctx.lineTo(s1[0] + Math.cos(ang) * r1, s1[1] + Math.sin(ang) * r1)
      ctx.stroke()
    }
    return
  }
  const p = bez(ue)
  const q = bez(Math.min(1, ue + 0.02))
  const ang = Math.atan2(q[1] - p[1], q[0] - p[0])
  // The envelope tips into its flight direction a little and flutters.
  const tip = clamp(ang, -0.6, 0.6) * 0.5 + Math.sin(e.u * 18) * 0.08
  const sz = k * (0.95 + 0.2 * Math.sin(e.u * Math.PI))
  ctx.save()
  ctx.translate(p[0], p[1])
  ctx.rotate(tip)
  ctx.scale(sz, sz)
  ctx.fillStyle = 'rgba(60,40,30,0.22)'
  rrect(ctx, -11, -5, 22, 15, 3)
  ctx.fill()
  ctx.fillStyle = '#fffaf2'
  rrect(ctx, -11, -8, 22, 15, 3)
  ctx.fill()
  ctx.strokeStyle = '#c9b8a6'
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(-10.5, -7.5)
  ctx.lineTo(0, 0.5)
  ctx.lineTo(10.5, -7.5)
  ctx.strokeStyle = '#b8a493'
  ctx.lineWidth = 1.2
  ctx.stroke()
  ctx.fillStyle = trailCol
  ctx.beginPath()
  ctx.arc(0, 0.2, 2.6, 0, TAU)
  ctx.fill()
  if (e.kind !== 'chat') {
    ctx.fillStyle = trailCol
    ctx.beginPath()
    ctx.arc(10, -9, 5, 0, TAU)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.font = `900 8px ${FONT}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(e.kind === 'ask' ? '?' : '↩', 10, -8.6)
  }
  ctx.restore()
  if (e.u < 0.15) {
    const u = e.u / 0.15
    ctx.fillStyle = rgba('#ffffff', 0.7 * (1 - u))
    for (let i = 0; i < 3; i++) {
      ctx.beginPath()
      ctx.arc(s0[0] - (6 + i * 5) * k * u, s0[1] + (i - 1) * 5 * k, (4 - i) * k, 0, TAU)
      ctx.fill()
    }
  }
}

const envelopeColor = (e: EnvelopeFrame): string =>
  e.kind === 'ask' ? '#d0795a' : e.kind === 'answer' ? '#5f9a6a' : '#8a7cc0'

// ---------------------------------------------------------------- room and huddle badges
function badgeAnchor(v: View, L: Layout, rf: RoomFrame): [number, number] | null {
  const room = L.rooms[rf.index]
  if (!room) return null
  const p = P(room.badge[0], 0, WALL_H + 0.42)
  return toScreen(v, p[0], p[1])
}

interface BadgeSize {
  w: number
  h: number
  f1: string
  f2: string
  topic: string
  label: string
}

function badgeSize(ctx: Ctx, topic0: string, label: string, k: number): BadgeSize {
  const f1 = `760 ${(12 * k).toFixed(2)}px ${FONT}`
  const f2 = `600 ${(10.5 * k).toFixed(2)}px ${FONT}`
  const topic = ellipsize(ctx, f1, topic0, 200 * k)
  return { f1, f2, topic, label, w: textW(ctx, f1, topic) + textW(ctx, f2, label) + 44 * k, h: 26 * k }
}

function roomLabel(rf: RoomFrame): string {
  const m = rf.meeting
  if (!m) return ''
  return m.status === 'ended'
    ? 'meeting ended'
    : m.status === 'paused'
      ? 'paused'
      : rf.members
        ? `${rf.members} in room`
        : 'starting…'
}

function drawBadge(
  ctx: Ctx,
  s: BadgeSize,
  status: string,
  cx: number,
  bottom: number,
  k: number,
  t: number,
  alpha: number,
  huddle: boolean,
): void {
  if (alpha <= 0.01) return
  const x = cx - s.w / 2
  const y = bottom - s.h
  const a0 = ctx.globalAlpha
  ctx.globalAlpha = a0 * alpha
  ctx.fillStyle = C.night ? 'rgba(0,0,0,0.3)' : 'rgba(110,78,50,0.15)'
  rrect(ctx, x, y + 2 * k, s.w, s.h, s.h / 2)
  ctx.fill()
  ctx.fillStyle = C.tagBg
  rrect(ctx, x, y, s.w, s.h, s.h / 2)
  ctx.fill()
  if (huddle) {
    ctx.save()
    ctx.setLineDash([3 * k, 2.5 * k])
    ctx.strokeStyle = C.night ? 'rgba(255,255,255,0.35)' : 'rgba(120,88,58,0.45)'
    ctx.lineWidth = 1.2 * k
    rrect(ctx, x + 0.5, y + 0.5, s.w - 1, s.h - 1, s.h / 2)
    ctx.stroke()
    ctx.restore()
  }
  const pulse = 0.5 + 0.5 * Math.abs(wave(t, 1))
  const dot = status === 'ended' ? '#9a8f86' : status === 'paused' ? '#e0a23a' : '#e2704f'
  ctx.fillStyle = dot
  ctx.beginPath()
  ctx.arc(x + 13 * k, y + s.h / 2, 4 * k, 0, TAU)
  ctx.fill()
  if (status === 'active') {
    ctx.strokeStyle = rgba(dot, 0.5 * pulse)
    ctx.lineWidth = 2 * k
    ctx.beginPath()
    ctx.arc(x + 13 * k, y + s.h / 2, (6 + 2 * pulse) * k, 0, TAU)
    ctx.stroke()
  }
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.font = s.f1
  ctx.fillStyle = C.tagInk
  ctx.fillText(s.topic, x + 24 * k, y + s.h / 2 + 0.5)
  ctx.font = s.f2
  ctx.fillStyle = C.tagSub
  ctx.fillText(s.label, x + 30 * k + textW(ctx, s.f1, s.topic), y + s.h / 2 + 0.5)
  ctx.globalAlpha = a0
}

function drawLeader(
  ctx: Ctx,
  from: [number, number],
  to: [number, number],
  color: string,
  k: number,
  alpha: number,
  width = 1.5,
): void {
  if (alpha <= 0.01) return
  ctx.save()
  ctx.globalAlpha *= alpha
  ctx.strokeStyle = color
  ctx.lineWidth = width * k
  ctx.lineCap = 'round'
  ctx.setLineDash([2.5 * k, 3 * k])
  ctx.beginPath()
  ctx.moveTo(from[0], from[1])
  ctx.lineTo(to[0], to[1])
  ctx.stroke()
  ctx.setLineDash([])
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.arc(from[0], from[1], 2 * k, 0, TAU)
  ctx.fill()
  ctx.restore()
}

// ---------------------------------------------------------------- placement
/** Card scale for the current zoom (shared with the DOM cards). */
export function labelScale(v: View, narrow = false): number {
  return clamp(Math.sqrt(v.s) * 1.1, narrow ? 0.66 : 0.8, 1.25)
}

/** A first guess at a DOM card's size before it has been measured. */
export function estimateCard(card: CardState): { w: number; h: number } {
  const lines = card.detail.split('\n')
  const longest = Math.min(44, Math.max(...lines.map((l) => l.length)))
  const shown = Math.min(5, lines.length + lines.reduce((n, l) => n + Math.floor(l.length / 44), 0))
  const live = card.blocking && card.status === 'pending'
  return { w: Math.max(card.quiet ? 210 : 236, 46 + longest * 7.4), h: (live ? 112 : 80) + shown * 17 }
}

/** Critically damped spring step: no overshoot. */
function spring(x: number, v: number, target: number, w: number, dt: number): [number, number] {
  const d = x - target
  const e = Math.exp(-w * dt)
  const c = v + w * d
  return [target + (d + c * dt) * e, (v - w * c * dt) * e]
}

/** Spring stiffness (rad/s): a label settles in about 0.2 s and never moves more than a fifth of the way per frame. */
const SPRING_W = 30
/** Long relocations (a bubble pushing a neighbour's tag aside) glide over about a third of a second. */
const SPRING_SLOW = 17
/** Seconds a displaced label keeps its spot before it may slide back home. */
const HOLD = 0.6
/** Seconds between unprompted re-searches for a closer free spot. */
const RESEARCH = 0.5

interface LabelState {
  /** Target offset from the natural spot, in units of the label scale k. */
  tx: number
  ty: number
  /** Drawn offset (k units) and its velocity. */
  x: number
  y: number
  vx: number
  vy: number
  leader: number
  alpha: number
  hold: number
  search: number
  /** Cards: placed under the agent (tail up). */
  below: boolean
  /** Has a target (false until first placed). */
  placed: boolean
  seen: number
  /** Size the label reserves: grows at once, shrinks only after it stayed smaller for a while, so a chip
   * that comes and goes does not shove the neighbours around. */
  rw: number
  rh: number
  shrinkAt: number
  /** Drawn tag size (k units), easing toward the measured one. */
  dw: number
  dh: number
  /** Spring stiffness for the current move: long moves glide more slowly. */
  sw: number
  /** Where the label sat last frame (screen px), for the items placed before it. */
  last: Rect | null
  /** Last visibility / leader targets: a target that changes while no time passes (a paused frame being
   * re-rendered after a card was measured) is applied at once, since there is no time to animate it in. */
  visT: boolean
  leadT: boolean
  /** Last measured tag size (k units), for the same rule. */
  twT: number
  thT: number
}

type ItemKind = 'card' | 'bubble' | 'huddle' | 'tag'

interface Item {
  id: string
  kind: ItemKind
  owner: string
  c: CharFrame | null
  /** Natural anchor: the label's bottom centre sits here (head top for agents). */
  anc: [number, number]
  /** Feet (cards may go below the agent). */
  foot: [number, number]
  w: number
  h: number
  /** Gap between the anchor and the label's bottom edge. */
  gap: number
  st: LabelState
  visible: boolean
  rect: Rect | null
  // payloads
  tag?: TagSize
  chipH?: number
  chipW?: number
  dots?: boolean
  showChip?: boolean
  bubble?: Bubble
  bsize?: BubbleSize
  card?: CardState
  huddle?: HuddleFrame
  bsz?: BadgeSize
}

interface Obstacle {
  r: Rect
  hard: boolean
  w: number
  owner?: string
  /** zone: the space right above a head, where that agent's own tag belongs. */
  kind: 'chrome' | 'card' | 'bubble' | 'head' | 'badge' | 'tag' | 'zone'
}

const LABEL_DY = [0, -14, -28, -44, -62, -84, -110, -140, -176]
const LABEL_DX = [0, -18, 18, -40, 40, -64, 64, -96, 96, -132, 132]
const CARD_DY = [0, -24, -50, -80, -115, -155, -200, -250]
const CARD_DX = [0, -50, 50, -100, 100, -160, 160, -230, 230, -310, 310]
const LABEL_CANDS: [number, number][] = []
for (const dy of LABEL_DY) for (const dx of LABEL_DX) LABEL_CANDS.push([dx, dy])
const CARD_CANDS: [number, number, boolean][] = []
for (const dy of CARD_DY) for (const dx of CARD_DX) CARD_CANDS.push([dx, dy, false])
for (const dy of [0, 24, 54]) for (const dx of CARD_DX) CARD_CANDS.push([dx, dy, true])

/**
 * The overlay keeps per-label placement state between frames; one instance lives as long as the renderer.
 * Scene time drives the springs, so stepping a paused clock frame by frame (screenshots, the video) animates
 * exactly like live playback, and a jump or a reload simply snaps everything into place.
 */
export class Overlay {
  private readonly states = new Map<string, LabelState>()
  private lastT = Number.NaN
  private frameNo = 0
  private queueKey: string | null = null
  private queueStepReq = 0
  private queued = false
  private queueSet = ''

  /** The queue card's arrows: show the previous or next waiting approval. */
  step(dir: number): void {
    this.queueStepReq += dir
  }

  reset(): void {
    this.states.clear()
    this.lastT = Number.NaN
  }

  draw(ctx: Ctx, F: Frame, L: Layout, env: OverlayEnv): OverlayResult {
    const v = env.view
    const k = labelScale(v, env.narrow)
    const t = F.t
    let dt = t - this.lastT
    const snap = !(dt >= 0 && dt <= 0.25)
    if (snap) dt = 0
    this.lastT = t
    const frame = ++this.frameNo
    const hits: Hit[] = []
    const cards: CardPlacement[] = []
    const crowded = F.chars.length > 12 || k < 0.9

    // ---------- bounds and fixed obstacles ----------
    const bounds: Rect = {
      x0: env.inset.left + 6,
      x1: env.vw - env.inset.right - 6,
      y0: 6,
      y1: env.vh - Math.max(6, env.inset.bottom - 8),
    }
    const obs: Obstacle[] = []
    for (const r of env.chrome)
      obs.push({
        r: { x0: r.x0 - 4, x1: r.x1 + 4, y0: r.y0 - 4, y1: r.y1 + 4 },
        hard: true,
        w: 1,
        kind: 'chrome',
      })
    // agents: heads are soft obstacles, hit boxes for clicks
    const heads = new Map<string, [number, number]>()
    for (const c of F.chars) {
      const r = c.rig
      if (!r) continue
      const h = toScreen(v, ...rigPt(r, r.hx, r.hy))
      const foot = toScreen(v, r.ox, r.oy)
      const rr = r.R * r.S * v.s
      heads.set(c.id, h)
      obs.push({
        r: { x0: h[0] - rr * 0.72, x1: h[0] + rr * 0.72, y0: h[1] - rr * 0.25, y1: h[1] + rr * 0.85 },
        hard: false,
        w: 0.7,
        owner: c.id,
        kind: 'head',
      })
      hits.push({
        kind: 'agent',
        id: c.id,
        x0: h[0] - rr * 1.15,
        x1: h[0] + rr * 1.15,
        y0: h[1] - rr * 1.3,
        y1: Math.max(foot[1], h[1] + rr * 2) + 4,
      })
    }
    const badges: { rf: RoomFrame; a: [number, number]; s: BadgeSize }[] = []
    for (const rf of F.rooms) {
      if (rf.badge <= 0.01 || !rf.meeting) continue
      const a0 = badgeAnchor(v, L, rf)
      if (!a0) continue
      const s = badgeSize(ctx, rf.meeting.topic, roomLabel(rf), k)
      // never cut by the screen edge (phones crop the sides of the office a little)
      const a: [number, number] = [
        clamp(a0[0], bounds.x0 + s.w / 2, Math.max(bounds.x0 + s.w / 2, bounds.x1 - s.w / 2)),
        a0[1],
      ]
      badges.push({ rf, a, s })
      const rect = {
        x0: a[0] - s.w / 2 - 4 * k,
        x1: a[0] + s.w / 2 + 4 * k,
        y0: a[1] - s.h - 4 * k,
        y1: a[1] + 6 * k,
      }
      obs.push({ r: rect, hard: false, w: 1, kind: 'badge' })
      hits.push({ kind: 'room', id: rf.meeting.meetingId, ...rect })
    }

    // ---------- items ----------
    const stateOf = (id: string): LabelState => {
      let s = this.states.get(id)
      if (!s) {
        s = {
          tx: 0,
          ty: 0,
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          leader: 0,
          alpha: 0,
          hold: 0,
          search: 0,
          below: false,
          placed: false,
          seen: frame,
          rw: 0,
          rh: 0,
          shrinkAt: 0,
          dw: 0,
          dh: 0,
          sw: SPRING_W,
          last: null,
          visT: false,
          leadT: false,
          twT: 0,
          thT: 0,
        }
        this.states.set(id, s)
      }
      s.seen = frame
      return s
    }
    const anchors = new Map<string, { head: [number, number]; foot: [number, number] }>()
    for (const c of F.chars) {
      const r = c.rig
      if (!r || c.pose.alpha < 0.05) continue
      const extra =
        c.look.acc === 'beanie' || c.look.acc === 'tuft' || c.look.acc === 'bun'
          ? 6
          : c.look.acc === 'beret'
            ? 3
            : 2
      anchors.set(c.id, {
        head: toScreen(v, ...rigPt(r, r.hx, r.headTop - extra - r.bob)),
        foot: toScreen(v, r.ox, r.oy),
      })
    }

    // approval cards: actionable ones (a decision the operator can make, or one just made) and quiet ones
    const live: { c: CharFrame; card: CardState }[] = []
    const quiet: { c: CharFrame; card: CardState }[] = []
    for (const c of F.chars) {
      if (!c.card || !anchors.has(c.id)) continue
      if (c.card.blocking) live.push({ c, card: c.card })
      else quiet.push({ c, card: c.card })
    }
    live.sort((a, b) => a.card.t0 - b.card.t0 || (a.c.id < b.c.id ? -1 : 1))
    const sizeOf = (card: CardState, key: string) => {
      const s = env.cardSize(key) ?? estimateCard(card)
      return { w: s.w * k, h: s.h * k }
    }
    const placeItem = (
      it: Item,
      cands: readonly (readonly [number, number, boolean?])[],
      hardAll: boolean,
      relaxed = false,
    ): boolean => {
      const st = it.st
      const isCard = it.kind === 'card'
      const rectAt = (dx: number, dy: number, below: boolean): Rect => {
        const cx = it.anc[0] + dx * k
        if (below) {
          const y0 = it.foot[1] + 12 * k + dy * k
          return { x0: cx - it.w / 2 - 3, x1: cx + it.w / 2 + 3, y0, y1: y0 + it.h + 3 }
        }
        const y1 = it.anc[1] - it.gap + dy * k
        return { x0: cx - it.w / 2 - 3, x1: cx + it.w / 2 + 3, y0: y1 - it.h - 3, y1: y1 + 2 }
      }
      // A walker's tag floats with it and simply passes over the labels it walks by (they stay put).
      const walker = it.kind === 'tag' && !!it.c && (it.c.pose.walking || it.c.pose.hop)
      const evalAt = (dx: number, dy: number, below: boolean): { ok: boolean; o: number; score: number } => {
        const r = rectAt(dx, dy, below)
        if (r.x0 < bounds.x0 || r.x1 > bounds.x1 || r.y0 < bounds.y0 || r.y1 > bounds.y1)
          return { ok: false, o: 0, score: Number.POSITIVE_INFINITY }
        const A = Math.max(1, (r.x1 - r.x0) * (r.y1 - r.y0))
        let o = 0
        for (const ob of obs) {
          if (ob.owner === it.owner) continue
          if (walker && (ob.kind === 'tag' || ob.kind === 'zone')) continue
          const a = area(r, ob.r)
          if (a <= 0) continue
          if (ob.hard || hardAll || (it.kind === 'bubble' && ob.kind === 'bubble' && !relaxed))
            return { ok: false, o: 0, score: Number.POSITIVE_INFINITY }
          // share of the smaller of the two that is covered, weighted by what is covered
          const B = Math.max(1, (ob.r.x1 - ob.r.x0) * (ob.r.y1 - ob.r.y0))
          const wgt =
            ob.kind === 'bubble'
              ? relaxed && it.kind === 'bubble'
                ? 5
                : 3
              : ob.kind === 'head'
                ? isCard
                  ? 1.5
                  : it.kind === 'bubble'
                    ? 1.6
                    : walker
                      ? 0.9
                      : 1.4
                : ob.kind === 'badge'
                  ? 0.8
                  : ob.kind === 'zone'
                    ? 0.9
                    : it.kind === 'bubble'
                      ? 0.8
                      : 1
          o += (a / Math.min(A, B)) * wgt
        }
        const dxw = it.kind === 'bubble' ? 0.9 : isCard ? 0.35 : 0.62
        const score = o * 160 + Math.abs(dx) * dxw + Math.abs(dy) * (isCard ? 0.45 : 0.72) + (below ? 60 : 0)
        return { ok: true, o, score }
      }
      let pick: [number, number, boolean] | null = null
      const prev: [number, number, boolean] | null = st.placed && !snap ? [st.tx, st.ty, st.below] : null
      const nat = evalAt(0, 0, false)
      if (nat.ok && nat.o === 0 && (!prev || (prev[0] === 0 && prev[1] === 0 && !prev[2]) || t >= st.hold))
        pick = [0, 0, false]
      else {
        const pe = prev ? evalAt(prev[0], prev[1], prev[2]) : null
        if (prev && pe?.ok && pe.o === 0 && t < st.search) pick = prev
        else {
          let best: [number, number, boolean] | null = null
          let bestS = Number.POSITIVE_INFINITY
          for (const cd of cands) {
            const e = evalAt(cd[0], cd[1], !!cd[2])
            if (e.score < bestS) {
              bestS = e.score
              best = [cd[0], cd[1], !!cd[2]]
              if (e.score === 0) break
            }
          }
          st.search = t + RESEARCH
          if (!best) pick = null
          else if (prev && pe?.ok && pe.score - bestS < 30 + pe.score * 0.25) pick = prev
          else {
            pick = best
            if (best[0] !== 0 || best[1] !== 0 || best[2]) st.hold = t + HOLD
          }
        }
      }
      if (!pick) return false
      if (pick[0] !== st.tx || pick[1] !== st.ty) {
        const far = Math.hypot(pick[0] - st.x, pick[1] - st.y)
        st.sw = far > 60 ? SPRING_SLOW : SPRING_W
      }
      const moved =
        !st.placed || st.below !== pick[2] || (dt === 0 && (pick[0] !== st.tx || pick[1] !== st.ty))
      st.tx = pick[0]
      st.ty = pick[1]
      st.below = pick[2]
      if (moved || snap) {
        st.x = st.tx
        st.y = st.ty
        st.vx = 0
        st.vy = 0
      }
      st.placed = true
      it.rect = rectAt(pick[0], pick[1], pick[2])
      return true
    }
    const advance = (st: LabelState, visible: boolean, displaced: boolean) => {
      if (snap) {
        st.x = st.tx
        st.y = st.ty
        st.vx = 0
        st.vy = 0
        st.alpha = visible ? 1 : 0
        st.leader = displaced ? 1 : 0
        return
      }
      if (dt === 0) {
        if (visible !== st.visT) st.alpha = visible ? 1 : 0
        if (displaced !== st.leadT) st.leader = displaced ? 1 : 0
      }
      st.visT = visible
      st.leadT = displaced
      ;[st.x, st.vx] = spring(st.x, st.vx, st.tx, st.sw, dt)
      ;[st.y, st.vy] = spring(st.y, st.vy, st.ty, st.sw, dt)
      const f = 1 - Math.exp(-dt / 0.12)
      st.alpha += ((visible ? 1 : 0) - st.alpha) * f
      st.leader += ((displaced ? 1 : 0) - st.leader) * (1 - Math.exp(-dt / 0.15))
    }

    // Cards next to their agents; when two decisions cannot both get a clean spot, one queue card docks.
    const docked = env.narrow
    const liveSet = live.map((x) => x.card.key).join(',')
    let queue = this.queued && liveSet === this.queueSet && live.length > 1
    const cardItems: Item[] = []
    const cardObs: Obstacle[] = []
    if (!docked && !queue) {
      for (const { c, card } of live) {
        const a = anchors.get(c.id)
        if (!a) continue
        const sz = sizeOf(card, card.key)
        const it: Item = {
          id: `card:${card.key}`,
          kind: 'card',
          owner: c.id,
          c,
          anc: a.head,
          foot: a.foot,
          w: sz.w,
          h: sz.h,
          gap: 10 * k,
          st: stateOf(`card:${card.key}`),
          visible: true,
          rect: null,
          card,
        }
        // other cards are hard obstacles; everything else only matters for the score
        if (!placeItem(it, CARD_CANDS, false) || !it.rect) {
          queue = live.length > 1
          break
        }
        const ob: Obstacle = { r: it.rect, hard: true, w: 1, kind: 'card' }
        obs.push(ob)
        cardObs.push(ob)
        cardItems.push(it)
      }
      if (queue) {
        for (const ob of cardObs) obs.splice(obs.indexOf(ob), 1)
        cardItems.length = 0
      }
    }
    this.queued = queue
    this.queueSet = liveSet
    let dock = 0
    const dockTop = env.inset.top + 4
    const dockX = clamp((bounds.x0 + bounds.x1) / 2, bounds.x0, bounds.x1)
    const dockLeaders: { from: [number, number]; to: [number, number] }[] = []
    if ((docked || queue) && live.length) {
      // one docked card: the current approval of the queue (or the only one)
      if (!live.some((x) => x.card.key === this.queueKey)) this.queueKey = live[0]?.card.key ?? null
      let idx = Math.max(
        0,
        live.findIndex((x) => x.card.key === this.queueKey),
      )
      if (this.queueStepReq) {
        idx = (((idx + this.queueStepReq) % live.length) + live.length) % live.length
        this.queueStepReq = 0
        this.queueKey = live[idx]?.card.key ?? null
      }
      const cur = live[idx]
      if (cur) {
        const key = live.length > 1 ? 'queue' : cur.card.key
        const sz = sizeOf(cur.card, key)
        const a = anchors.get(cur.c.id)
        cards.push({
          key,
          agentId: cur.c.id,
          card: cur.card,
          x: dockX,
          y: dockTop + sz.h,
          k,
          tailX: dockX,
          tail: 'none',
          quiet: false,
          queue: live.length > 1 ? { index: idx, count: live.length } : null,
        })
        const r = {
          x0: dockX - sz.w / 2 - 4,
          x1: dockX + sz.w / 2 + 4,
          y0: dockTop - 4,
          y1: dockTop + sz.h + 6,
        }
        obs.push({ r, hard: true, w: 1, kind: 'card' })
        dock = sz.h + 12
        if (a) dockLeaders.push({ from: a.head, to: [dockX, dockTop + sz.h + 2] })
      }
    } else this.queueStepReq = 0
    const cardLeaders: { from: [number, number]; to: [number, number] }[] = []
    for (const it of cardItems) {
      const card = it.card as CardState
      advance(it.st, true, false)
      const below = it.st.below
      // A card pushed away from its agent keeps a line from its tail down to the head.
      const cx = it.anc[0] + it.st.x * k
      const edge = below
        ? it.foot[1] + 12 * k + it.st.y * k - 8 * k
        : it.anc[1] - it.gap + it.st.y * k + 8 * k
      const tipX = clamp(it.anc[0], cx - it.w / 2 + 18 * k, cx + it.w / 2 - 18 * k)
      const to: [number, number] = below ? [it.foot[0], it.foot[1]] : [it.anc[0], it.anc[1] - 2]
      if (Math.hypot(tipX - to[0], edge - to[1]) > 16 * k) cardLeaders.push({ from: to, to: [tipX, edge] })
      cards.push({
        key: card.key,
        agentId: it.owner,
        card,
        x: it.anc[0] + it.st.x * k,
        y: below ? it.foot[1] + 12 * k + it.st.y * k : it.anc[1] - it.gap + it.st.y * k,
        k,
        tailX: it.anc[0],
        tail: below ? 'up' : 'down',
        quiet: false,
        queue: null,
      })
    }
    // Quiet cards (nothing to decide) take what space is left; when none is clean they become a chip.
    const quietChip = new Set<string>()
    for (const { c, card } of quiet) {
      const a = anchors.get(c.id)
      if (!a) continue
      if (docked) {
        quietChip.add(c.id)
        continue
      }
      const sz = sizeOf(card, card.key)
      const it: Item = {
        id: `card:${card.key}`,
        kind: 'card',
        owner: c.id,
        c,
        anc: a.head,
        foot: a.foot,
        w: sz.w,
        h: sz.h,
        gap: 10 * k,
        st: stateOf(`card:${card.key}`),
        visible: true,
        rect: null,
        card,
      }
      if (!placeItem(it, CARD_CANDS, false) || !it.rect) {
        quietChip.add(c.id)
        continue
      }
      // a quiet card must not sit on top of labels either: only a clean spot counts
      let clean = true
      for (const ob of obs)
        if (ob.owner !== c.id && ob.kind !== 'head' && area(it.rect, ob.r) > 0) clean = false
      if (!clean) {
        quietChip.add(c.id)
        continue
      }
      obs.push({ r: it.rect, hard: true, w: 1, kind: 'card' })
      advance(it.st, true, false)
      const below = it.st.below
      cards.push({
        key: card.key,
        agentId: c.id,
        card,
        x: a.head[0] + it.st.x * k,
        y: below ? a.foot[1] + 12 * k + it.st.y * k : a.head[1] - it.gap + it.st.y * k,
        k,
        tailX: a.head[0],
        tail: below ? 'up' : 'down',
        quiet: true,
        queue: null,
      })
    }
    const cardNext = new Set(cards.filter((p) => p.tail !== 'none').map((p) => p.agentId))

    // ---------- bubbles, huddles, tags in priority order ----------
    const order = [...F.chars].filter((c) => anchors.has(c.id))
    order.sort((a, b) => (a.selected === b.selected ? (a.id < b.id ? -1 : 1) : a.selected ? -1 : 1))
    const bubbles: Item[] = []
    const tags: Item[] = []
    const huddles: Item[] = []
    // envelopes land on the recipient's tag: a short pulse when they arrive
    const pulses = new Map<string, { u: number; col: string }>()
    for (const e of F.envelopes)
      if (e.after >= 0 && e.after < 0.5) pulses.set(e.to, { u: e.after / 0.5, col: envelopeColor(e) })
    const placeBubble = (c: CharFrame) => {
      const a = anchors.get(c.id)
      if (!a || !c.bubble) return
      const label = c.bubble.kind === 'ask' ? 'ASKS' : c.bubble.kind === 'answer' ? 'ANSWERS' : null
      const bs = bubbleSize(ctx, c.bubble, k, t, c.agent.name, label)
      const it: Item = {
        id: `bubble:${c.id}`,
        kind: 'bubble',
        owner: c.id,
        c,
        anc: a.head,
        foot: a.foot,
        w: bs.w,
        h: bs.h + 8 * k,
        gap: 2 * k,
        st: stateOf(`bubble:${c.id}`),
        visible: true,
        rect: null,
        bubble: c.bubble,
        bsize: bs,
      }
      if (
        (!placeItem(it, LABEL_CANDS, false) || !it.rect) &&
        (!placeItem(it, LABEL_CANDS, false, true) || !it.rect)
      ) {
        // nowhere at all (cards and chrome all around): stay above the head anyway, bubbles are never hidden
        it.st.tx = 0
        it.st.ty = 0
        it.st.placed = true
        it.rect = {
          x0: a.head[0] - bs.w / 2,
          x1: a.head[0] + bs.w / 2,
          y0: a.head[1] - 10 * k - bs.h,
          y1: a.head[1],
        }
      }
      obs.push({ r: it.rect, hard: false, w: 1, owner: c.id, kind: 'bubble' })
      bubbles.push(it)
    }
    const placeTag = (c: CharFrame) => {
      const a = anchors.get(c.id)
      if (!a) return
      // agents off screen (zoomed in) cost nothing: no search, nothing drawn
      if (a.head[0] < -80 || a.head[0] > env.vw + 80 || a.head[1] < -40 || a.head[1] > env.vh + 160) return
      const st = stateOf(`tag:${c.id}`)
      const focus = c.selected || c.hovered
      const pill = crowded && !focus
      const tag = tagSize(ctx, c.agent.name, env.vendorLabel(c.agent.vendor), pill ? null : c.note, k, pill)
      // The card and the bubble both carry the agent's name: the tag steps aside while either is up.
      const hidden = (cardNext.has(c.id) && !quietChip.has(c.id)) || (!!c.bubble && t < c.bubble.t1)
      const waitChip = quietChip.has(c.id) && c.card ? c.card : null
      const chipAlive = !!c.chip && (!crowded || focus || c.chip.u < 5)
      const showChip = !!waitChip || chipAlive
      const label = waitChip ? waitChip.command : (c.chip?.cur.label ?? '')
      const chipH = showChip ? 19 * k + 5 * k : c.thinking ? 24 * k + 5 * k : 0
      const cw = showChip ? chipW(ctx, label, k) : c.thinking ? 38 * k : 0
      // reserve the largest recent size (see LabelState.rw)
      const w = Math.max(tag.w, cw)
      const h = tag.h + chipH
      if (snap || st.rw === 0 || (w >= st.rw - 0.5 && h >= st.rh - 0.5) || t >= st.shrinkAt) {
        st.rw = w
        st.rh = h
        st.shrinkAt = t + 1.2
      } else {
        st.rw = Math.max(st.rw, w)
        st.rh = Math.max(st.rh, h)
      }
      const it: Item = {
        id: `tag:${c.id}`,
        kind: 'tag',
        owner: c.id,
        c,
        anc: a.head,
        foot: a.foot,
        w: Math.max(w, st.rw),
        h: Math.max(h, st.rh),
        gap: 8 * k,
        st,
        visible: !hidden,
        rect: null,
        tag,
        chipH,
        chipW: cw,
        dots: !showChip && c.thinking,
        showChip,
      }
      if (!hidden) {
        const ok = placeItem(it, LABEL_CANDS, false)
        // A label that cannot sit near its head is hidden until the agent is hovered or selected.
        const far = Math.hypot(it.st.tx, it.st.ty) * k > 70 * k
        if (!ok || (far && crowded && !focus)) it.visible = focus
        if (!ok && focus) {
          st.tx = 0
          st.ty = 0
          st.placed = true
        }
        if (it.visible && it.rect) obs.push({ r: it.rect, hard: false, w: 1, owner: c.id, kind: 'tag' })
      }
      st.last = it.visible ? it.rect : null
      tags.push(it)
    }
    const sel = order.filter((c) => c.selected)
    for (const c of sel) placeBubble(c)
    for (const c of sel) placeTag(c)
    // Bubbles go first but try not to sit on the tags the neighbours already show (where they were last
    // frame): a bubble shifting a little beats a neighbour's tag sliding across the room.
    const prevTags: Obstacle[] = []
    for (const c of order) {
      if (c.selected) continue
      const last = this.states.get(`tag:${c.id}`)?.last
      if (last && !c.bubble) prevTags.push({ r: last, hard: false, w: 1, owner: c.id, kind: 'tag' })
    }
    obs.push(...prevTags)
    for (const c of order) if (!c.selected) placeBubble(c)
    for (const ob of prevTags) obs.splice(obs.indexOf(ob), 1)
    // The space right above each head is where that agent's tag belongs: nobody else's tag should sit there.
    for (const c of order) {
      const a = anchors.get(c.id)
      if (!a || c.selected) continue
      obs.push({
        r: { x0: a.head[0] - 26 * k, x1: a.head[0] + 26 * k, y0: a.head[1] - 34 * k, y1: a.head[1] - 6 * k },
        hard: false,
        w: 1,
        owner: c.id,
        kind: 'zone',
      })
    }
    for (const h of F.huddles) {
      const pts = h.members.map((id) => anchors.get(id)?.head).filter((p): p is [number, number] => !!p)
      if (!pts.length) continue
      const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length
      const top = Math.min(...pts.map((p) => p[1]))
      const bsz = badgeSize(ctx, h.topic, `huddle · ${h.members.length} at desks`, k)
      const it: Item = {
        id: `huddle:${h.meetingId}`,
        kind: 'huddle',
        owner: `huddle:${h.meetingId}`,
        c: null,
        anc: [cx, top - 46 * k],
        foot: [cx, top],
        w: bsz.w,
        h: bsz.h,
        gap: 0,
        st: stateOf(`huddle:${h.meetingId}`),
        visible: true,
        rect: null,
        huddle: h,
        bsz,
      }
      if (placeItem(it, LABEL_CANDS, false) && it.rect) {
        obs.push({ r: it.rect, hard: false, w: 1, kind: 'badge' })
        hits.push({ kind: 'room', id: h.meetingId, ...it.rect })
      } else it.visible = false
      huddles.push(it)
    }
    // Seated and standing agents keep their tags put; a walker's tag yields as it passes by.
    const moving = (c: CharFrame) => c.pose.walking || c.pose.hop
    for (const c of order) if (!c.selected && !moving(c)) placeTag(c)
    for (const c of order) if (!c.selected && moving(c)) placeTag(c)

    // ---------- springs, leader budget ----------
    let leaders = crowded ? 6 : 10
    for (const it of [...bubbles, ...huddles, ...tags]) {
      const displaced = Math.abs(it.st.tx) > 7 || it.st.ty < -7
      const lead = displaced && it.visible && leaders > 0
      if (lead) leaders--
      advance(it.st, it.visible, lead)
    }
    // drop the state of labels that are gone
    for (const [id, s] of this.states) if (frame - s.seen > 2) this.states.delete(id)

    // ---------- draw: floor-level effects ----------
    for (const b of badges) {
      const st = b.rf.meeting?.status ?? 'active'
      drawBadge(ctx, b.s, st, b.a[0], b.a[1], k, t, b.rf.badge, false)
    }
    for (const c of F.chars) {
      if (c.act !== 'raise' || !c.rig) continue
      const h = toScreen(v, ...rigPt(c.rig, c.rig.hR[0], c.rig.hR[1]))
      glowAt(ctx, h[0], h[1], 20 * k, c.card?.quiet ? '#c7d3e0' : '#ffc35a', 0.5 + 0.2 * Math.sin(t * 6))
    }
    // huddles: dotted links from the badge to every member, then the badge
    for (const it of huddles) {
      if (!it.visible || !it.huddle || !it.bsz) continue
      const cx = it.anc[0] + it.st.x * k
      const by = it.anc[1] + it.st.y * k
      ctx.save()
      ctx.globalAlpha = 0.6 * it.st.alpha
      for (const id of it.huddle.members) {
        const p = anchors.get(id)?.head
        if (!p) continue
        drawLeader(ctx, [p[0], p[1] - 2], [cx, by - 2], C.night ? '#c9bfe0' : '#a58f7a', k, 1, 1.3)
      }
      ctx.restore()
      drawBadge(ctx, it.bsz, it.huddle.status, cx, by, k, t, it.st.alpha, true)
    }
    // docked cards, and cards that had to move away: a leader from the card down to its agent
    for (const d of [...dockLeaders, ...cardLeaders]) {
      ctx.save()
      ctx.globalAlpha = 0.85
      drawLeader(ctx, [d.from[0], d.from[1] - 2], d.to, '#f5a524', k, 1, 2)
      ctx.restore()
    }

    // ---------- tags, back to front ----------
    const tagPos = new Map<string, { cx: number; top: number; w: number; bottom: number }>()
    const tagOrder = [...tags].sort(
      (p, q) => p.anc[1] - q.anc[1] || (p.c?.hovered ? 1 : 0) - (q.c?.hovered ? 1 : 0),
    )
    for (const it of tagOrder) {
      const c = it.c as CharFrame
      const al = it.st.alpha * clamp(c.pose.alpha, 0, 1)
      const cx = it.anc[0] + it.st.x * k
      const bottom = it.anc[1] - it.gap + it.st.y * k
      if (it.st.leader > 0.01 && al > 0.01) {
        ctx.save()
        ctx.globalAlpha = al * 0.85
        drawLeader(ctx, [it.anc[0], it.anc[1] - 2], [cx, bottom + 2], c.look.color, k, it.st.leader)
        ctx.restore()
      }
      if (!it.tag) continue
      // the tag's own size eases too (a note line or a wider name grows in instead of popping)
      const st = it.st
      const tw0 = it.tag.w / k
      const th0 = it.tag.h / k
      const changedNow = dt === 0 && (Math.abs(tw0 - st.twT) > 0.01 || Math.abs(th0 - st.thT) > 0.01)
      st.twT = tw0
      st.thT = th0
      if (snap || st.dw <= 0 || changedNow) {
        st.dw = it.tag.w / k
        st.dh = it.tag.h / k
      } else {
        const f = 1 - Math.exp(-dt / 0.07)
        st.dw += (it.tag.w / k - st.dw) * f
        st.dh += (it.tag.h / k - st.dh) * f
      }
      if (al <= 0.01) continue
      const tw = st.dw * k
      const th = st.dh * k
      tagPos.set(c.id, { cx, top: bottom - it.h, w: Math.max(tw, it.w), bottom })
      ctx.save()
      ctx.globalAlpha = al
      drawTag(ctx, c, it.tag, cx, bottom, k, it.anc[0], pulses.get(c.id) ?? null, tw, th)
      const above = bottom - th - 5 * k
      if (it.showChip) {
        const wait = quietChip.has(c.id) ? c.card : null
        if (wait) drawChip(ctx, 'wait', wait.command, cx, above, k, 1, 0)
        else if (c.chip) {
          const fade = crowded && !(c.selected || c.hovered) ? clamp((5 - c.chip.u) / 0.6, 0, 1) : 1
          drawChipState(ctx, c.chip, cx, above, k, fade)
        }
      } else if (it.dots) drawDots(ctx, t, cx, above - 5 * k, k, 1)
      ctx.restore()
      hits.push({
        kind: 'agent',
        id: c.id,
        x0: cx - it.w / 2,
        x1: cx + it.w / 2,
        y0: bottom - it.h,
        y1: bottom,
      })
    }
    // zzz after the tags, on the side the tag leaves free
    for (const c of F.chars) {
      if (!c.sleepy) continue
      const a = anchors.get(c.id)
      if (!a) continue
      const tp = tagPos.get(c.id)
      const off = tp ? tp.cx - a.head[0] : 0
      const side = off > 4 ? -1 : 1
      const half = tp ? tp.w / 2 : 12 * k
      const x = (tp ? tp.cx : a.head[0]) + side * (half + 8 * k)
      drawZzz(ctx, t, x, a.head[1] - 2 * k, side, k, c.look.idx)
    }

    // ---------- speech bubbles above the tags ----------
    for (const it of bubbles) {
      const c = it.c as CharFrame
      if (!it.bubble || !it.bsize) continue
      const cx = it.anc[0] + it.st.x * k
      // the rect's bottom includes the tail: the body ends 8k above it
      const bottom = it.anc[1] - it.gap + it.st.y * k - 8 * k
      const head: [number, number] = [it.anc[0], it.anc[1]]
      ctx.save()
      ctx.globalAlpha = clamp(c.pose.alpha, 0, 1)
      drawBubble(ctx, it.bubble, it.bsize, t, cx, bottom, k, head, c.look.color, it.st.leader)
      ctx.restore()
      if (it.rect) hits.push({ kind: 'agent', id: c.id, ...it.rect })
    }
    // room lines said by the operator or the system
    for (const b of badges) {
      const rb = b.rf.bubble
      if (!rb) continue
      const label = rb.kind === 'operator' ? 'YOU' : 'OFFICEMATES'
      const bs = bubbleSize(ctx, rb, k, t, label, null)
      const half = bs.w / 2
      const bx = clamp(b.a[0], bounds.x0 + half, Math.max(bounds.x0 + half, bounds.x1 - half))
      drawBubble(
        ctx,
        rb,
        bs,
        t,
        bx,
        b.a[1] - 34 * k,
        k,
        [b.a[0], b.a[1] - 26 * k],
        rb.kind === 'operator' ? '#e0a23a' : '#9aa7b8',
        0,
      )
    }

    // ---------- envelopes fly above everything, over the label stacks ----------
    const launch = (id: string): [number, number] | null => {
      const tp = tagPos.get(id)
      if (tp) return [tp.cx, tp.top - 2]
      const a = anchors.get(id)
      return a ? [a.head[0], a.head[1] - 4] : null
    }
    for (const e of F.envelopes) {
      const s1 = launch(e.to)
      if (!s1) continue
      const s0 =
        e.from === 'operator'
          ? ([env.vw - env.inset.right - 40, env.inset.top + 30] as [number, number])
          : launch(e.from)
      if (!s0) continue
      const dist = Math.hypot(s1[0] - s0[0], s1[1] - s0[1])
      const apex = Math.min(s0[1], s1[1]) - 34 * k - dist * 0.12
      drawEnvelope(ctx, e, s0, s1, apex, k)
    }
    return { cards, hits, dock }
  }
}
