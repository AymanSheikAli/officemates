// What floats over the scene, drawn in screen pixels: one tag per agent with its name and state, a small
// bubble when it says something, the topic over a busy meeting room, the computers along the outer wall, and
// messages flying as envelopes. Nothing here explains anything in words: that is the job of the chat and the
// list below the office. Tags never cover each other, and a bubble is left out when it would cover one.

import { rigPt } from './character'
import type { CharFrame, EnvelopeFrame, Frame, RoomFrame } from './frame'
import { P, type Rect, SLAB, TH, TW, WALL_H } from './iso'
import { type LabelBox, Labels, overlaps, type PlacedLabel } from './labels'
import type { Layout } from './layout'
import { clamp, easeBack, easeInOut, TAU, wave } from './math'
import { ellipsize, FONT, rgba, rrect, textW } from './prims'
import { C } from './theme'

type Ctx = CanvasRenderingContext2D
type Point = [number, number]

export interface View {
  s: number
  ox: number
  oy: number
}

export interface OverlayEnv {
  view: View
  vw: number
  vh: number
  /** One line about an agent, for the label of the one pointed at. */
  describe(agentId: string): { machine: string; doing: string }
}

export interface Hit extends Rect {
  kind: 'agent' | 'room'
  id: string
}

/** Text never gets smaller than about 11 px, however far the camera is away. */
export function labelScale(v: View): number {
  return clamp(Math.sqrt(v.s) * 1.15, 0.94, 1.25)
}

/** Floor on screen each agent needs, in square pixels, before everybody gets a name tag. */
const ROOM_PER_NAME = 4000

/** False while the camera is so far away that names would fill the picture. */
export function namesFit(L: Pick<Layout, 'W' | 'D'>, agents: number, v: View): boolean {
  return L.W * L.D * ((TW * TH) / 2) * v.s * v.s >= ROOM_PER_NAME * agents
}

const toScreen = (v: View, x: number, y: number): Point => [x * v.s + v.ox, y * v.s + v.oy]

const AMBER = '#f3a51f'
const AMBER_INK = '#2e2008'

const DOT = {
  working: { day: '#4b9b66', night: '#7fd39a' },
  idle: { day: '#b9a793', night: '#8d84a3' },
} as const

const dotOf = (state: keyof typeof DOT): string => DOT[state][C.night ? 'night' : 'day']

const ENVELOPE = { ask: '#d0795a', answer: '#5f9a6a', chat: '#8a7cc0' } as const

/** An agent on screen with everything that is drawn above it. */
interface Person {
  c: CharFrame
  head: Head
  tag: TagSize
}

export class Overlay {
  private readonly labels = new Labels()

  draw(ctx: Ctx, F: Frame, L: Layout, env: OverlayEnv): Hit[] {
    const k = labelScale(env.view)
    const bounds: Rect = { x0: 6, x1: env.vw - 6, y0: 6, y1: env.vh - 6 }
    const hits: Hit[] = []

    const signs = roomSigns(ctx, F, L, env, k)
    for (const sign of signs) {
      drawRoomSign(ctx, sign, F.t, k)
      hits.push({ kind: 'room', id: sign.meetingId, ...sign.rect })
    }
    drawMachineNames(ctx, L, env.view, k)

    const roomy = namesFit(L, F.chars.length, env.view)
    const people = peopleOnScreen(ctx, F, env, k)
    const signRects = signs.map((s) => s.rect)
    const placed = this.labels.place(
      people.map((p) => labelBox(p, roomy, k)),
      signRects,
      bounds,
      F.t,
    )

    /** Top edge of what stands above a head: bubbles and envelopes start there. */
    const tops = new Map<string, Point>()
    const solid = [...signRects]
    for (const p of people) {
      const { c, head } = p
      hits.push({ kind: 'agent', id: c.id, ...head.body })
      const at = placed.get(c.id)
      if (!at || at.alpha <= 0.02 || c.hovered) {
        tops.set(c.id, [head.top[0], head.top[1] - 4 * k])
        continue
      }
      const rect = labelRect(p, at, k)
      if (at.small) drawMark(ctx, p, rect, at.alpha, k, F.t)
      else drawTag(ctx, p, rect, at.alpha, k, F.t)
      hits.push({ kind: 'agent', id: c.id, ...rect })
      if (at.shown) solid.push(rect)
      tops.set(c.id, [at.x, head.top[1] + (rect.y0 - head.top[1]) * at.alpha])
    }
    for (const { c, head, tag } of people) {
      const [x, y] = tops.get(c.id) as Point
      withAlpha(ctx, c.pose.alpha, () => {
        if (!c.needs && !c.hovered) drawBubble(ctx, c, F.t, x, y - 4 * k, k, solid, roomy)
        if (c.sleepy) drawZzz(ctx, F.t, x + tag.w / 2 + 6 * k, head.top[1] - 6 * k, k, c.look.idx, solid)
      })
    }

    // The person sits at the chat, left of the office: that is where envelopes come from and go to.
    const chat: Point = [-14, env.vh * 0.42]
    for (const e of F.envelopes) {
      const from = e.from === 'operator' ? chat : tops.get(e.from)
      const to = e.to === 'operator' ? chat : tops.get(e.to)
      if (from && to) drawEnvelope(ctx, e, from, to, k)
    }

    const pointed = people.find((p) => p.c.hovered)
    if (pointed) drawTip(ctx, pointed.c, env.describe(pointed.c.id), pointed.head.top, bounds, k)
    return hits
  }
}

function withAlpha(ctx: Ctx, alpha: number, draw: () => void): void {
  ctx.save()
  ctx.globalAlpha *= clamp(alpha, 0, 1)
  draw()
  ctx.restore()
}

// ---------- agents ----------

interface Head {
  /** Just above the hair or hat. */
  top: Point
  /** The head itself. */
  face: Rect
  /** Where a click counts as this agent. */
  body: Rect
}

const HAT_HEIGHT: Partial<Record<CharFrame['look']['acc'], number>> = { beanie: 6, tuft: 6, bun: 6, beret: 3 }

function headOf(c: CharFrame, v: View): Head | null {
  const r = c.rig
  if (!r) return null
  const [x, y] = toScreen(v, ...rigPt(r, r.hx, r.hy))
  const foot = toScreen(v, r.ox, r.oy)
  const radius = r.R * r.S * v.s
  return {
    top: toScreen(v, ...rigPt(r, r.hx, r.headTop - (HAT_HEIGHT[c.look.acc] ?? 2) - r.bob)),
    face: { x0: x - radius * 0.8, x1: x + radius * 0.8, y0: y - radius * 0.8, y1: y + radius * 0.8 },
    body: {
      x0: x - radius * 1.2,
      x1: x + radius * 1.2,
      y0: y - radius * 1.3,
      y1: Math.max(foot[1], y + radius * 2) + 4,
    },
  }
}

/** Everybody in the picture, from the back to the front. */
function peopleOnScreen(ctx: Ctx, F: Frame, env: OverlayEnv, k: number): Person[] {
  const out: Person[] = []
  for (const c of F.chars) {
    const head = headOf(c, env.view)
    if (!head || c.pose.alpha <= 0.05) continue
    const [x, y] = head.top
    if (x < -40 || x > env.vw + 40 || y < -40 || y > env.vh + 60) continue
    out.push({ c, head, tag: tagSize(ctx, c, k) })
  }
  return out.sort((a, b) => a.head.top[1] - b.head.top[1])
}

/** With little room only those who matter right now keep their name. */
function labelBox({ c, head, tag }: Person, roomy: boolean, k: number): LabelBox {
  return {
    id: c.id,
    x: head.top[0],
    bottom: head.top[1] - 7 * k,
    w: tag.w,
    h: tag.h,
    ...(c.needs ? { mark: MARK_SIZE * k } : {}),
    face: head.face,
    show: c.hovered || c.selected ? 'always' : c.needs ? 'first' : roomy ? 'room' : 'never',
    moving: c.pose.walking || c.pose.hop,
  }
}

interface TagSize {
  w: number
  h: number
  font: string
  text: string
  /** Where the name starts, after the dot or the mark. */
  indent: number
}

function tagSize(ctx: Ctx, c: CharFrame, k: number): TagSize {
  const font = `650 ${(12 * k).toFixed(2)}px ${FONT}`
  const text = ellipsize(ctx, font, c.agent.name, 130 * k)
  const indent = (c.needs ? 20 : 17) * k
  return { font, text, indent, w: indent + textW(ctx, font, text) + 8 * k, h: 20 * k }
}

const MARK_SIZE = 19

function labelRect({ tag }: Person, at: PlacedLabel, k: number): Rect {
  const w = at.small ? MARK_SIZE * k : tag.w
  const h = at.small ? MARK_SIZE * k : tag.h
  return { x0: at.x - w / 2, x1: at.x + w / 2, y0: at.bottom - h, y1: at.bottom }
}

/** The name with a dot for busy or free. It turns amber while the agent waits for the person. */
function drawTag(ctx: Ctx, { c, head, tag }: Person, at: Rect, alpha: number, k: number, t: number): void {
  const mid = (at.y0 + at.y1) / 2
  const urgent = c.needs === 'approval'
  const fill = urgent ? AMBER : C.tagBg
  withAlpha(ctx, c.pose.alpha * alpha, () => {
    if (urgent) drawPulse(ctx, at, k, t)
    drawTail(ctx, head.top, at, fill, k)
    pill(ctx, at, k, tag.h / 2, fill)
    if (c.needs === 'input' || c.selected) {
      ctx.strokeStyle = c.needs ? AMBER : c.look.color
      ctx.lineWidth = 2
      ctx.stroke()
    }
    if (c.needs)
      drawExclamation(ctx, at.x0 + 11 * k, mid, 6 * k, urgent ? AMBER_INK : AMBER, urgent ? AMBER : '#fff')
    else drawDot(ctx, c, at.x0 + 10 * k, mid, k, t)
    text(ctx, tag.text, tag.font, urgent ? AMBER_INK : C.tagInk, at.x0 + tag.indent, mid + 0.5)
  })
}

/** Stands in for the tag of an agent that waits for the person when there is no room for its name. */
function drawMark(ctx: Ctx, { c, head }: Person, at: Rect, alpha: number, k: number, t: number): void {
  const urgent = c.needs === 'approval'
  const r = (at.y1 - at.y0) / 2
  withAlpha(ctx, c.pose.alpha * alpha, () => {
    if (urgent) drawPulse(ctx, at, k, t)
    drawTail(ctx, head.top, at, C.tagBg, k)
    ctx.fillStyle = C.tagBg
    disc(ctx, at.x0 + r, at.y0 + r, r)
    drawExclamation(ctx, at.x0 + r, at.y0 + r, r - 1.5 * k, AMBER, urgent ? AMBER_INK : '#fff')
  })
}

/** An amber ring that opens and fades, around whatever waits for an approval. */
function drawPulse(ctx: Ctx, at: Rect, k: number, t: number): void {
  const beat = 0.5 + 0.5 * wave(t, 0.9)
  ctx.strokeStyle = rgba(AMBER, 0.4 * (1 - beat))
  ctx.lineWidth = (3 + beat * 9) * k
  rrect(ctx, at.x0, at.y0, at.x1 - at.x0, at.y1 - at.y0, (at.y1 - at.y0) / 2)
  ctx.stroke()
}

/** Ties a tag to its head: a small point under it, and a line when the tag had to move up. */
function drawTail(ctx: Ctx, top: Point, at: Rect, fill: string, k: number): void {
  const round = (at.y1 - at.y0) / 2
  const x = clamp(top[0], at.x0 + round, at.x1 - round)
  if (top[1] - at.y1 > 12 * k) {
    ctx.strokeStyle = rgba(C.night ? '#cfc4e6' : '#8a6f57', 0.55)
    ctx.lineWidth = 1.3 * k
    ctx.beginPath()
    ctx.moveTo(x, at.y1)
    ctx.lineTo(top[0], top[1] - 2 * k)
    ctx.stroke()
  }
  ctx.fillStyle = fill
  ctx.beginPath()
  ctx.moveTo(x - 4 * k, at.y1 - 1)
  ctx.lineTo(x, at.y1 + 4 * k)
  ctx.lineTo(x + 4 * k, at.y1 - 1)
  ctx.closePath()
  ctx.fill()
}

function drawDot(ctx: Ctx, c: CharFrame, x: number, y: number, k: number, t: number): void {
  const working = c.agent.status.state === 'working'
  const color = dotOf(working ? 'working' : 'idle')
  if (working) {
    ctx.fillStyle = rgba(color, 0.18 + 0.12 * wave(t, 0.8, c.look.idx))
    disc(ctx, x, y, 5.6 * k)
  }
  ctx.fillStyle = color
  disc(ctx, x, y, 3.2 * k)
}

function drawExclamation(ctx: Ctx, x: number, y: number, r: number, fill: string, ink: string): void {
  ctx.fillStyle = fill
  disc(ctx, x, y, r)
  ctx.fillStyle = ink
  rrect(ctx, x - r * 0.15, y - r * 0.58, r * 0.3, r * 0.68, r * 0.15)
  ctx.fill()
  disc(ctx, x, y + r * 0.44, r * 0.18)
}

function disc(ctx: Ctx, x: number, y: number, r: number): void {
  ctx.beginPath()
  ctx.arc(x, y, r, 0, TAU)
  ctx.fill()
}

function pill(ctx: Ctx, at: Rect, k: number, r: number, fill: string = C.tagBg): void {
  const w = at.x1 - at.x0
  const h = at.y1 - at.y0
  ctx.fillStyle = C.night ? 'rgba(0,0,0,0.3)' : 'rgba(110,78,50,0.16)'
  rrect(ctx, at.x0, at.y0 + 1.5 * k, w, h, r)
  ctx.fill()
  ctx.fillStyle = fill
  rrect(ctx, at.x0, at.y0, w, h, r)
  ctx.fill()
  ctx.strokeStyle = C.tagLine
  ctx.lineWidth = 1
  ctx.stroke()
}

function text(ctx: Ctx, s: string, font: string, color: string, x: number, y: number): void {
  ctx.font = font
  ctx.fillStyle = color
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillText(s, x, y)
}

/** It said something, or it is thinking: a small bubble, where that covers no name. */
function drawBubble(
  ctx: Ctx,
  c: CharFrame,
  t: number,
  x: number,
  bottom: number,
  k: number,
  solid: readonly Rect[],
  roomy: boolean,
): void {
  if (!c.speech && !(c.thinking && roomy)) return
  const w = (c.speech ? 28 : 32) * k
  const rect: Rect = { x0: x - w / 2, x1: x + w / 2, y0: bottom - 19 * k, y1: bottom }
  if (solid.some((o) => overlaps(rect, o))) return
  if (c.speech) drawSpeech(ctx, c.speech, t, x, bottom, k)
  else drawDots(ctx, t, x, bottom, k)
}

function drawSpeech(
  ctx: Ctx,
  s: NonNullable<CharFrame['speech']>,
  t: number,
  x: number,
  bottom: number,
  k: number,
): void {
  const pop = easeBack((t - s.t0) / 0.28)
  const fade = 1 - clamp((t - s.t1) / 0.25, 0, 1)
  if (fade <= 0.01) return
  ctx.save()
  ctx.globalAlpha *= fade
  ctx.translate(x, bottom)
  ctx.scale(pop, pop)
  bubble(ctx, 28 * k, 19 * k, k)
  ctx.fillStyle = ENVELOPE[s.kind]
  for (const [i, w] of [14, 9].entries()) {
    rrect(ctx, -7 * k, (-19 + 5.4 + i * 5) * k, w * k, 2.6 * k, 1.3 * k)
    ctx.fill()
  }
  ctx.restore()
}

/** Three dots: thinking. */
function drawDots(ctx: Ctx, t: number, x: number, bottom: number, k: number): void {
  ctx.save()
  ctx.translate(x, bottom)
  bubble(ctx, 32 * k, 18 * k, k)
  ctx.fillStyle = C.night ? '#8f7f72' : '#8a7a6c'
  for (let i = 0; i < 3; i++) {
    const hop = Math.max(0, Math.sin(t * TAU * 1.2 - i * 0.9)) * 2.4 * k
    ctx.beginPath()
    ctx.arc((i - 1) * 7.4 * k, -9 * k - hop, 2.1 * k, 0, TAU)
    ctx.fill()
  }
  ctx.restore()
}

/** An empty bubble standing on (0, 0) with a small tail. */
function bubble(ctx: Ctx, w: number, h: number, k: number): void {
  ctx.fillStyle = C.night ? 'rgba(0,0,0,0.28)' : 'rgba(110,78,50,0.16)'
  rrect(ctx, -w / 2, -h + 2 * k, w, h, 8 * k)
  ctx.fill()
  ctx.fillStyle = C.bubble
  rrect(ctx, -w / 2, -h, w, h, 8 * k)
  ctx.fill()
  ctx.beginPath()
  ctx.moveTo(-4 * k, -0.5)
  ctx.lineTo(0, 4 * k)
  ctx.lineTo(4 * k, -0.5)
  ctx.closePath()
  ctx.fill()
}

function drawZzz(
  ctx: Ctx,
  t: number,
  x: number,
  y: number,
  k: number,
  idx: number,
  solid: readonly Rect[],
): void {
  const area: Rect = { x0: x - 6 * k, x1: x + 18 * k, y0: y - 30 * k, y1: y + 8 * k }
  if (solid.some((o) => overlaps(area, o))) return
  ctx.save()
  const alpha = ctx.globalAlpha
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'
  for (let i = 0; i < 2; i++) {
    const p = (t * 0.35 + i / 2 + idx * 0.13) % 1
    ctx.globalAlpha = alpha * Math.sin(p * Math.PI) * 0.9
    ctx.font = `800 ${((10 + p * 7) * k).toFixed(1)}px ${FONT}`
    ctx.fillStyle = C.night ? '#c9c0ea' : '#8a7fae'
    ctx.fillText('z', x + p * 10 * k, y - p * 22 * k)
  }
  ctx.restore()
}

/** Name, machine and what it is doing, for the agent under the pointer. */
function drawTip(
  ctx: Ctx,
  c: CharFrame,
  info: { machine: string; doing: string },
  at: Point,
  bounds: Rect,
  k: number,
): void {
  const f1 = `650 ${(13 * k).toFixed(1)}px ${FONT}`
  const f2 = `450 ${(12 * k).toFixed(1)}px ${FONT}`
  const room = Math.min(280 * k, bounds.x1 - bounds.x0 - 28 * k)
  const name = ellipsize(ctx, f1, c.agent.name, room * 0.55)
  const machine = ellipsize(ctx, f2, info.machine, room * 0.4)
  const doing = ellipsize(ctx, f2, info.doing, room)
  const nameW = textW(ctx, f1, name)
  const w = Math.max(nameW + 8 * k + textW(ctx, f2, machine), textW(ctx, f2, doing)) + 24 * k
  const h = 46 * k
  const x = clamp(at[0] - w / 2, bounds.x0, Math.max(bounds.x0, bounds.x1 - w))
  const y = clamp(at[1] - h - 6 * k, bounds.y0, bounds.y1 - h)
  pill(ctx, { x0: x, x1: x + w, y0: y, y1: y + h }, k, 10 * k)
  text(ctx, name, f1, C.tagInk, x + 12 * k, y + 15.5 * k)
  text(ctx, machine, f2, C.tagSub, x + 20 * k + nameW, y + 15.5 * k)
  text(ctx, doing, f2, C.tagInk, x + 12 * k, y + 32 * k)
}

// ---------- places ----------

/**
 * Which computer each group of desks is, written along the outer wall where nothing is in the way. Offices
 * with several rows of desks go without; the sidebar groups the agents the same way.
 */
function drawMachineNames(ctx: Ctx, L: Layout, v: View, k: number): void {
  const rows = new Set(L.pods.map((p) => p.zone[2]))
  if (L.pods.length < 2 || rows.size > 1) return
  const font = `600 ${(12 * k).toFixed(2)}px ${FONT}`
  for (const pod of L.pods) {
    const [x, y] = toScreen(v, ...P((pod.zone[0] + pod.zone[1]) / 2, L.D, -SLAB))
    // A long name at the edge of the picture moves along the wall before it is cut.
    const room = x - 24 * k
    const slide = clamp(textW(ctx, font, pod.name) - room, 0, 32 * k)
    if (room + slide < 40 * k) continue
    const name = ellipsize(ctx, font, pod.name, room + slide)
    const left = x + slide - 4 * k - textW(ctx, font, name)
    const mid = y + (slide * TH) / TW + 13 * k
    ctx.fillStyle = pod.hue
    disc(ctx, left - 9 * k, mid, 3.6 * k)
    text(ctx, name, font, C.night ? '#c9bedb' : '#5c4938', left, mid + 0.5)
  }
}

interface RoomSign {
  meetingId: string
  topic: string
  font: string
  status: string
  alpha: number
  rect: Rect
}

function roomSigns(ctx: Ctx, F: Frame, L: Layout, env: OverlayEnv, k: number): RoomSign[] {
  const out: RoomSign[] = []
  for (const rf of F.rooms) {
    const at = signAnchor(env.view, L, rf)
    if (!at || !rf.meeting || rf.badge <= 0.01) continue
    const font = `650 ${(12.5 * k).toFixed(2)}px ${FONT}`
    const topic = ellipsize(ctx, font, rf.meeting.topic, 190 * k)
    const w = textW(ctx, font, topic) + 32 * k
    const h = 25 * k
    const x = clamp(at[0], 8 + w / 2, Math.max(8 + w / 2, env.vw - 8 - w / 2))
    const bottom = Math.max(at[1], 8 + h)
    out.push({
      meetingId: rf.meeting.meetingId,
      topic,
      font,
      status: rf.meeting.status,
      alpha: rf.badge,
      rect: { x0: x - w / 2, x1: x + w / 2, y0: bottom - h, y1: bottom },
    })
  }
  return out
}

function signAnchor(v: View, L: Layout, rf: RoomFrame): Point | null {
  const room = L.rooms[rf.index]
  if (!room) return null
  const p = P(room.badge[0], 0, WALL_H + 0.42)
  return toScreen(v, p[0], p[1])
}

function drawRoomSign(ctx: Ctx, b: RoomSign, t: number, k: number): void {
  const { x0, y0, y1 } = b.rect
  const y = (y0 + y1) / 2
  ctx.save()
  ctx.globalAlpha *= b.alpha
  pill(ctx, b.rect, k, (y1 - y0) / 2)
  const dot = b.status === 'ended' ? '#9a8f86' : b.status === 'paused' ? AMBER : '#e2704f'
  if (b.status === 'active') {
    ctx.fillStyle = rgba(dot, 0.2 + 0.12 * wave(t, 0.8))
    ctx.beginPath()
    ctx.arc(x0 + 14 * k, y, 7 * k, 0, TAU)
    ctx.fill()
  }
  ctx.fillStyle = dot
  ctx.beginPath()
  ctx.arc(x0 + 14 * k, y, 4 * k, 0, TAU)
  ctx.fill()
  text(ctx, b.topic, b.font, C.tagInk, x0 + 23 * k, y + 0.5)
  ctx.restore()
}

// ---------- messages ----------

function drawEnvelope(ctx: Ctx, e: EnvelopeFrame, a: Point, b: Point, k: number): void {
  const apex = Math.min(a[1], b[1]) - 26 * k - Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.12
  const c: Point = [(a[0] + b[0]) / 2, 2 * apex - (a[1] + b[1]) / 2]
  const at = (u: number): Point => [
    (1 - u) * (1 - u) * a[0] + 2 * (1 - u) * u * c[0] + u * u * b[0],
    (1 - u) * (1 - u) * a[1] + 2 * (1 - u) * u * c[1] + u * u * b[1],
  ]
  const color = ENVELOPE[e.kind]
  if (e.after >= 0) {
    // It landed: a ring opens where it arrived.
    const u = clamp(e.after / 0.5, 0, 1)
    ctx.strokeStyle = rgba(color, 1 - u)
    ctx.lineWidth = 2 * k
    ctx.beginPath()
    ctx.arc(b[0], b[1], (5 + u * 16) * k, 0, TAU)
    ctx.stroke()
    return
  }
  const u = easeInOut(e.u)
  ctx.lineCap = 'round'
  ctx.lineWidth = 2.4 * k
  for (let i = 0; i < 10; i++) {
    const from = at(Math.max(0, u - 0.24 + i * 0.024))
    const to = at(Math.max(0, u - 0.24 + (i + 1) * 0.024))
    ctx.strokeStyle = rgba(color, 0.05 * (i + 1))
    ctx.beginPath()
    ctx.moveTo(from[0], from[1])
    ctx.lineTo(to[0], to[1])
    ctx.stroke()
  }
  const p = at(u)
  const q = at(Math.min(1, u + 0.02))
  ctx.save()
  ctx.translate(p[0], p[1])
  ctx.rotate(clamp(Math.atan2(q[1] - p[1], q[0] - p[0]), -0.6, 0.6) * 0.5 + Math.sin(e.u * 18) * 0.06)
  ctx.scale(k, k)
  ctx.fillStyle = 'rgba(60,40,30,0.2)'
  rrect(ctx, -11, -6, 22, 15, 3)
  ctx.fill()
  ctx.fillStyle = '#fffaf2'
  rrect(ctx, -11, -8, 22, 15, 3)
  ctx.fill()
  ctx.strokeStyle = '#c4b19d'
  ctx.lineWidth = 1.1
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(-10.5, -7.2)
  ctx.lineTo(0, 0.6)
  ctx.lineTo(10.5, -7.2)
  ctx.stroke()
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.arc(0, 0.4, 2.8, 0, TAU)
  ctx.fill()
  ctx.restore()
}
