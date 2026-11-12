// The office canvas: owns the camera (pan, zoom, pinch, animated auto-fit), the cached static layer, depth
// sorting, the overlay and the DOM approval cards, and runs the frame loop on a scene clock.

import type { MachineInfo } from '../../../src/shared/protocol'
import { CardLayer } from './cards'
import { drawCharBody, drawCharHands, rigChar } from './character'
import type { Clock } from './clock'
import { type Drawable, depthSort } from './depth'
import {
  type Bounds,
  drawClockHands,
  drawDoor,
  drawDoorLight,
  drawFloorRings,
  drawFrameLights,
  drawSelection,
  drawSignDot,
  drawStatic,
  drawWallScreens,
  sceneBounds,
} from './env'
import type { CharFrame, Frame } from './frame'
import { drawFurnitureDynamic, drawFurnitureStatic, hasDynamic } from './furniture'
import { type Box3, boxScreenRect, DESK_H, P, type Pt, SEAT_H } from './iso'
import type { Layout } from './layout'
import { clamp, lerp } from './math'
import { type Hit, Overlay, type Rect, type View } from './overlay'
import { pathPoly, rgba } from './prims'
import type { Scene } from './scene'
import { C, setTheme } from './theme'

export interface RendererActions {
  decide(approvalId: string, decision: 'allow' | 'deny'): void
  /** Show an approval in the Approvals tab (full detail and reasons). */
  review(approvalId: string): void
  select(agentId: string | null): void
  openMeeting(meetingId: string): void
}

export interface Insets {
  top: number
  right: number
  bottom: number
  left: number
}

export interface RendererOptions {
  canvas: HTMLCanvasElement
  cardHost: HTMLElement
  scene: Scene
  clock: Clock
  actions: RendererActions
  /** Called before each frame (the fixture feed pumps its frames here). */
  beforeFrame?: (t: number) => void
  machine(deviceId: string): MachineInfo | undefined
  vendorLabel(vendor: string): string
}

// iOS WebKit refuses canvases over 16.7 MP (and 4096 px a side is the safe limit on older devices), so the
// static layer never asks for more: past it only the visible part of the office is cached, at full detail.
const MAX_CACHE_DIM = 4096
const MAX_CACHE_PX = 16e6
/** Page chrome positions are re-read this often (ms); labels treat them as no-go areas. */
const CHROME_EVERY = 250

export class OfficeRenderer {
  readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  readonly scene: Scene
  readonly clock: Clock
  view: View = { s: 1, ox: 0, oy: 0 }
  private target: View | null = null
  private userMoved = false
  private vw = 0
  private vh = 0
  private dpr = 1
  private insets: Insets = { top: 84, right: 24, bottom: 64, left: 24 }
  private themeId: 'day' | 'night' = 'day'
  private cache: {
    cv: HTMLCanvasElement | null
    key: string
    scale: number
    b: Bounds | null
    /** Whole office cached (false: only the visible region, when the whole one would be too big). */
    full: boolean
  } = {
    cv: null,
    key: '',
    scale: 0,
    b: null,
    full: true,
  }
  private furniture: Drawable[] = []
  private F: Frame | null = null
  private raf = 0
  private last = 0
  private lastZoomAt = 0
  private hits: Hit[] = []
  private readonly cards: CardLayer
  private readonly overlay = new Overlay()
  private chrome: Rect[] = []
  private chromeAt = -1e9
  /** Height of the docked approval card band (phones); the camera keeps the office below it. */
  private dock = 0
  private cacheAt = 0
  private seenAgents = new Set<string>()
  private seenCards = new Set<string>()
  private followReady = false
  private fitted = false
  private focusUntil = 0
  private fade: { cv: HTMLCanvasElement; at: number } | null = null
  private readonly sprites = new Map<
    string,
    { cv: HTMLCanvasElement; key: string; scale: number; x: number; y: number; w: number; h: number }
  >()
  private spriteBudget = 0
  private readonly opts: RendererOptions
  private readonly cleanups: (() => void)[] = []
  /** Average frame cost in ms (debug). */
  frameMs = 0

  constructor(opts: RendererOptions) {
    this.opts = opts
    this.canvas = opts.canvas
    const ctx = this.canvas.getContext('2d')
    if (!ctx) throw new Error('canvas 2d is not available')
    this.ctx = ctx
    this.scene = opts.scene
    this.clock = opts.clock
    this.cards = new CardLayer(opts.cardHost, {
      decide: (id, d) => opts.actions.decide(id, d),
      review: (id) => opts.actions.review(id),
      step: (dir) => this.overlay.step(dir),
    })
    this.scene.onLayout = (L) => this.onLayout(L)
    this.onLayout(this.scene.layout)
    this.bindInput()
    this.resize()
  }

  // ---------- public ----------

  start(): void {
    if (this.raf) return
    this.last = performance.now()
    const loop = (now: number) => {
      this.raf = requestAnimationFrame(loop)
      const dt = Math.min(100, now - this.last)
      this.last = now
      this.clock.tick(dt)
      this.step(dt)
      try {
        const t0 = performance.now()
        this.render(this.clock.now())
        this.frameMs = this.frameMs * 0.95 + (performance.now() - t0) * 0.05
      } catch (e) {
        console.error(e)
      }
    }
    this.raf = requestAnimationFrame(loop)
  }

  stop(): void {
    cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  destroy(): void {
    this.stop()
    for (const c of this.cleanups) c()
    this.cards.clear()
  }

  setTheme(id: 'day' | 'night', animate = true): void {
    if (id === this.themeId) return
    if (animate && this.vw > 0) {
      const cv = document.createElement('canvas')
      cv.width = this.canvas.width
      cv.height = this.canvas.height
      cv.getContext('2d')?.drawImage(this.canvas, 0, 0)
      this.fade = { cv, at: performance.now() }
    }
    this.themeId = id
    this.cache.key = ''
  }

  setInsets(ins: Insets): void {
    const same =
      ins.top === this.insets.top &&
      ins.right === this.insets.right &&
      ins.bottom === this.insets.bottom &&
      ins.left === this.insets.left
    this.insets = ins
    if (!same && !this.userMoved) this.target = this.fitView()
  }

  /** Re-fit the camera to the whole office (double-click, key 0, layout change). */
  fit(animate = true): void {
    this.userMoved = false
    const v = this.fitView()
    if (animate) this.target = v
    else {
      this.view = v
      this.target = null
    }
  }

  resize(): void {
    const r = this.canvas.getBoundingClientRect()
    this.vw = Math.max(1, Math.round(r.width || window.innerWidth))
    this.vh = Math.max(1, Math.round(r.height || window.innerHeight))
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5)
    this.canvas.width = Math.round(this.vw * this.dpr)
    this.canvas.height = Math.round(this.vh * this.dpr)
    this.chromeAt = -1e9
    if (!this.userMoved) {
      this.view = this.fitView()
      this.target = null
    }
  }

  /** Phones: approval cards dock under the HUD and the scene steps aside for them. */
  get narrow(): boolean {
    return this.vw < 760
  }

  /** Renders one frame at scene time t right now (tests, paused screenshots). */
  renderAt(t: number): Frame {
    this.opts.beforeFrame?.(t)
    this.target = null
    this.render(t)
    return this.F as Frame
  }

  get frame(): Frame | null {
    return this.F
  }

  /** Screen position (CSS px) of an agent's head, for tests and the inspector. */
  agentScreen(agentId: string): { x: number; y: number } | null {
    const c = this.F?.byId.get(agentId)
    if (!c?.rig) return null
    const r = c.rig
    return {
      x: (r.ox + r.hx * r.S) * this.view.s + this.view.ox,
      y: (r.oy + r.hy * r.S) * this.view.s + this.view.oy,
    }
  }

  // ---------- frame ----------

  private step(dt: number): void {
    this.opts.beforeFrame?.(this.clock.now())
    if (this.target) {
      const k = 1 - Math.exp(-dt / 140)
      const v = this.view
      const tg = this.target
      v.s = lerp(v.s, tg.s, k)
      v.ox = lerp(v.ox, tg.ox, k)
      v.oy = lerp(v.oy, tg.oy, k)
      if (Math.abs(v.s - tg.s) < 1e-4 && Math.abs(v.ox - tg.ox) < 0.3 && Math.abs(v.oy - tg.oy) < 0.3) {
        this.view = { ...tg }
        this.target = null
      }
    }
  }

  private onLayout(L: Layout): void {
    this.cache.key = ''
    this.sprites.clear()
    this.furniture = L.furniture.map((f) => {
      const dyn = hasDynamic(f)
      const box = f.box
      // Pieces with additive glows (lamp, the coffee machine light) must blend live, so they are not cached.
      const cacheable = f.kind !== 'lamp' && f.kind !== 'counter' && f.kind !== 'monitor'
      const d: Drawable = {
        box,
        rect: boxScreenRect(box),
        draw: () => {
          if (!cacheable || !this.drawSprite(f)) drawFurnitureStatic(this.ctx, f)
          if (dyn && this.F) drawFurnitureDynamic(this.ctx, f, this.F)
        },
      }
      return d
    })
    if (!this.userMoved && this.vw > 1) {
      // The first real floor plan is framed at once; later changes glide.
      if (!this.fitted && L.pods.length) {
        this.view = this.fitView()
        this.target = null
      } else this.target = this.fitView()
    }
    if (L.pods.length) this.fitted = true
  }

  /**
   * Static furniture is rendered once per theme and zoom into its own small canvas and blitted in depth
   * order, so big offices stay cheap. Sprites rebuild a few per frame after a zoom to avoid a hitch.
   */
  private drawSprite(f: Layout['furniture'][number]): boolean {
    const key = this.cache.key
    const scale = this.cache.scale
    if (!key || !scale) return false
    let sp = this.sprites.get(f.id)
    if (!sp || sp.key !== key || sp.scale !== scale) {
      if (this.spriteBudget <= 0) return false
      this.spriteBudget--
      const r = boxScreenRect(f.box)
      const pad = 26
      const x = r.x0 - pad
      const y = r.y0 - pad - 12
      const w = r.x1 - r.x0 + pad * 2
      const h = r.y1 - r.y0 + pad * 2 + 12
      const cv = sp?.cv ?? document.createElement('canvas')
      cv.width = Math.max(1, Math.ceil(w * scale))
      cv.height = Math.max(1, Math.ceil(h * scale))
      const c = cv.getContext('2d')
      if (!c) return false
      c.setTransform(scale, 0, 0, scale, -x * scale, -y * scale)
      drawFurnitureStatic(c, f)
      sp = { cv, key, scale, x, y, w, h }
      this.sprites.set(f.id, sp)
    }
    this.ctx.drawImage(sp.cv, sp.x, sp.y, sp.w, sp.h)
    return true
  }

  private fitView(): View {
    const b = sceneBounds(this.scene.layout)
    // The docked card gets its own band above the office, so it never covers the scene (with the bottom
    // sheet pulled up the office gets small; collapsing the sheet gives it the room back).
    const ins = { ...this.insets, top: this.insets.top + (this.narrow ? this.dock : 0) }
    const aw = Math.max(80, this.vw - ins.left - ins.right)
    const ah = Math.max(80, this.vh - ins.top - ins.bottom)
    let bw = b.x1 - b.x0
    const bh = b.y1 - b.y0
    const cx = (b.x0 + b.x1) / 2
    const cy = (b.y0 + b.y1) / 2
    // Portrait phones: the whole width minus a sliver of empty margin (the door and the lounge stay in
    // view), and the office sits right under the HUD instead of floating in the middle of the free space.
    const portrait = aw < ah * 0.8
    if (portrait) bw *= 0.9
    const s = clamp(Math.min(aw / bw, ah / bh), 0.15, 3)
    const oy = portrait ? ins.top + 2 - b.y0 * s : ins.top + ah / 2 - cy * s
    return { s, ox: ins.left + aw / 2 - cx * s, oy }
  }

  private ensureCache(): void {
    const L = this.scene.layout
    const want = this.view.s * this.dpr
    const key = `${this.themeId}|${L.key}`
    const b = sceneBounds(L)
    const bw = b.x1 - b.x0
    const bh = b.y1 - b.y0
    const full =
      bw * want <= MAX_CACHE_DIM && bh * want <= MAX_CACHE_DIM && bw * bh * want * want <= MAX_CACHE_PX
    // the visible part of the office, in iso px
    const v = this.view
    const vis: Bounds = {
      x0: Math.max(b.x0, -v.ox / v.s),
      y0: Math.max(b.y0, -v.oy / v.s),
      x1: Math.min(b.x1, (this.vw - v.ox) / v.s),
      y1: Math.min(b.y1, (this.vh - v.oy) / v.s),
    }
    const now = performance.now()
    const stale = !this.cache.cv || this.cache.key !== key || full !== this.cache.full
    const rescale =
      !!this.cache.cv &&
      Math.abs(this.cache.scale - want) / want > 0.02 &&
      now - this.lastZoomAt > 160 &&
      !this.target
    const cb = this.cache.b
    const off =
      !full &&
      !!cb &&
      (vis.x0 < cb.x0 - 1 || vis.y0 < cb.y0 - 1 || vis.x1 > cb.x1 + 1 || vis.y1 > cb.y1 + 1) &&
      now - this.cacheAt > 120
    if (!stale && !rescale && !off) return
    let region = b
    if (!full) {
      // Zoomed in far: cache the view plus a margin at full detail instead of a blurry whole office.
      const mx = (vis.x1 - vis.x0) * 0.3
      const my = (vis.y1 - vis.y0) * 0.3
      region = {
        x0: Math.max(b.x0, vis.x0 - mx),
        y0: Math.max(b.y0, vis.y0 - my),
        x1: Math.min(b.x1, vis.x1 + mx),
        y1: Math.min(b.y1, vis.y1 + my),
      }
    }
    const rw = Math.max(1, region.x1 - region.x0)
    const rh = Math.max(1, region.y1 - region.y0)
    let sc = Math.min(want, MAX_CACHE_DIM / rw, MAX_CACHE_DIM / rh)
    sc = Math.min(sc, Math.sqrt(MAX_CACHE_PX / (rw * rh)))
    const cv = this.cache.cv ?? document.createElement('canvas')
    cv.width = Math.max(1, Math.ceil(rw * sc))
    cv.height = Math.max(1, Math.ceil(rh * sc))
    const c = cv.getContext('2d')
    if (!c) return
    c.setTransform(sc, 0, 0, sc, -region.x0 * sc, -region.y0 * sc)
    setTheme(this.themeId)
    drawStatic(c, L)
    this.cache = { cv, key, scale: want, b: region, full }
    this.cacheAt = now
  }

  /** Size in pixels of the cached static layer (tests). */
  get cacheSize(): { w: number; h: number; full: boolean } {
    return { w: this.cache.cv?.width ?? 0, h: this.cache.cv?.height ?? 0, full: this.cache.full }
  }

  /** Page chrome over the canvas, re-read now and then: labels never go under it. */
  private chromeRects(): Rect[] {
    const now = performance.now()
    if (now - this.chromeAt < CHROME_EVERY) return this.chrome
    this.chromeAt = now
    const base = this.canvas.getBoundingClientRect()
    const out: Rect[] = []
    for (const el of document.querySelectorAll<HTMLElement>('[data-chrome]')) {
      for (const r of el.getClientRects()) {
        if (r.width < 1 || r.height < 1) continue
        out.push({
          x0: r.left - base.left,
          x1: r.right - base.left,
          y0: r.top - base.top,
          y1: r.bottom - base.top,
        })
      }
    }
    this.chrome = out
    return out
  }

  /**
   * Phones: when something happens off screen (an agent comes in or leaves, a new approval) the camera pans
   * to it, keeping the zoom; it goes back to the fitted view a few seconds later unless the user took over.
   */
  private followEvents(F: Frame): void {
    const agents = new Set<string>()
    const cards = new Set<string>()
    let focus: { x: number; y: number } | null = null
    for (const c of F.chars) {
      agents.add(c.id)
      const isNewAgent = !this.seenAgents.has(c.id) || (c.pose.walking && c.pose.alpha < 1)
      const isNewCard =
        !!c.card && c.card.blocking && c.card.status === 'pending' && !this.seenCards.has(c.card.key)
      if (c.card) cards.add(c.card.key)
      if (!(isNewAgent || isNewCard) || !this.narrow) continue
      const at = this.agentScreen(c.id)
      if (!at) continue
      const ins = this.insets
      const out =
        at.x < ins.left + 30 ||
        at.x > this.vw - ins.right - 30 ||
        at.y < ins.top + this.dock + 20 ||
        at.y > this.vh - ins.bottom - 20
      if (out) focus = at
    }
    this.seenAgents = agents
    this.seenCards = cards
    if (!this.followReady) {
      // the first frame just learns who is there
      this.followReady = true
      return
    }
    if (focus) {
      const base = this.target ?? this.view
      const ins = this.insets
      const cx = (ins.left + this.vw - ins.right) / 2
      const cy = (ins.top + this.dock + this.vh - ins.bottom) / 2
      this.target = { s: base.s, ox: this.view.ox + (cx - focus.x), oy: this.view.oy + (cy - focus.y) }
      this.focusUntil = performance.now() + 4500
    } else if (this.focusUntil && performance.now() > this.focusUntil) {
      this.focusUntil = 0
      if (!this.userMoved) this.target = this.fitView()
    }
  }

  private charDrawables(F: Frame, opening: [number, number]): Drawable[] {
    const out: Drawable[] = []
    const ctx = this.ctx
    const L = this.scene.layout
    for (const c of F.chars) {
      const r = c.rig
      if (!r) continue
      const root = P(c.pose.x, c.pose.y, c.pose.z)
      const withAlpha = (fn: () => void) => () => {
        ctx.save()
        ctx.globalAlpha = c.pose.alpha
        if (c.pose.x < 0.02) clipDoor(ctx, L, opening)
        fn()
        ctx.restore()
      }
      // While stepping onto or off a chair the body sorts above the seat for the whole hop, so the seat and
      // backrest never trade places with it mid-move.
      const z0 = c.pose.hop ? Math.max(c.pose.z, SEAT_H + 0.01) : c.pose.z
      out.push({
        box: {
          x0: c.pose.x - 0.22,
          x1: c.pose.x + 0.22,
          y0: c.pose.y - 0.22,
          y1: c.pose.y + 0.22,
          z0,
          z1: z0 + 1.6,
        },
        rect: {
          x0: root[0] - 24 * r.S,
          x1: root[0] + 24 * r.S,
          y0: root[1] + (r.headTop - 12) * r.S,
          y1: root[1] + 10,
        },
        draw: withAlpha(() => drawCharBody(ctx, F, c)),
      })
      if (r.splitHands && c.pose.seated) {
        const s = c.pose.seated
        const cs = Math.cos(s.facing)
        const sn = Math.sin(s.facing)
        const hx = s.x + cs * 0.7
        const hy = s.y + sn * 0.7
        const ax = Math.abs(cs) > 0.5
        const box: Box3 = ax
          ? { x0: hx - 0.12, x1: hx + 0.12, y0: hy - 0.3, y1: hy + 0.3, z0: DESK_H, z1: DESK_H + 0.3 }
          : { x0: hx - 0.3, x1: hx + 0.3, y0: hy - 0.12, y1: hy + 0.12, z0: DESK_H, z1: DESK_H + 0.3 }
        out.push({
          box,
          rect: {
            x0: root[0] - 28 * r.S,
            x1: root[0] + 28 * r.S,
            y0: root[1] + (r.bodyTop - 6) * r.S,
            y1: root[1] + 24 * r.S,
          },
          draw: withAlpha(() => drawCharHands(ctx, c)),
        })
      }
    }
    return out
  }

  private render(t: number): void {
    const F = this.scene.frameAt(t)
    this.F = F
    setTheme(this.themeId)
    for (const c of F.chars) c.rig = rigChar(F, c)
    this.ensureCache()
    this.spriteBudget = 80
    const ctx = this.ctx
    const dpr = this.dpr
    const L = this.scene.layout
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const g = ctx.createLinearGradient(0, 0, 0, this.vh)
    g.addColorStop(0, C.bg0)
    g.addColorStop(1, C.bg1)
    ctx.fillStyle = g
    ctx.fillRect(0, 0, this.vw, this.vh)
    const spot = [80 * this.view.s + this.view.ox, 220 * this.view.s + this.view.oy]
    const rad = Math.max(this.vw, this.vh) * 0.6
    const rg = ctx.createRadialGradient(
      spot[0] as number,
      spot[1] as number,
      0,
      spot[0] as number,
      spot[1] as number,
      rad,
    )
    rg.addColorStop(0, rgba(C.bgSpot, C.bgSpotA))
    rg.addColorStop(1, rgba(C.bgSpot, 0))
    ctx.fillStyle = rg
    ctx.fillRect(0, 0, this.vw, this.vh)
    const s = this.view.s * dpr
    ctx.setTransform(s, 0, 0, s, this.view.ox * dpr, this.view.oy * dpr)
    const b = this.cache.b
    if (this.cache.cv && b) {
      ctx.imageSmoothingEnabled = true
      ctx.drawImage(this.cache.cv, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0)
    }
    drawFrameLights(ctx, L, F)
    drawDoorLight(ctx, L, F.door)
    drawFloorRings(ctx, F)
    drawSelection(ctx, F)
    for (const pod of L.pods) drawSignDot(ctx, pod, this.opts.machine(pod.deviceId)?.online ?? false, t)
    drawClockHands(ctx, L, F.wall)
    drawWallScreens(ctx, L, F)
    const opening = drawDoor(ctx, L, F.door)
    const list = depthSort([...this.furniture, ...this.charDrawables(F, opening)])
    for (const d of list) d.draw()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const res = this.overlay.draw(ctx, F, L, {
      view: this.view,
      vw: this.vw,
      vh: this.vh,
      inset: this.insets,
      chrome: this.chromeRects(),
      narrow: this.narrow,
      cardSize: (key) => this.cards.size(key),
      vendorLabel: this.opts.vendorLabel,
    })
    this.hits = res.hits
    this.cards.update(res.cards, F)
    if (Math.abs(res.dock - this.dock) > 2) {
      const first = !this.followReady
      this.dock = res.dock
      if (!this.userMoved) {
        if (first) {
          this.view = this.fitView()
          this.target = null
        } else this.target = this.fitView()
      }
    }
    this.followEvents(F)
    if (this.fade) {
      const u = (performance.now() - this.fade.at) / 450
      if (u >= 1) this.fade = null
      else {
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.globalAlpha = 1 - u * u * (3 - 2 * u)
        ctx.drawImage(this.fade.cv, 0, 0)
        ctx.globalAlpha = 1
      }
    }
  }

  // ---------- input ----------

  private hitAt(x: number, y: number): Hit | null {
    let best: Hit | null = null
    for (const h of this.hits) {
      if (x < h.x0 || x > h.x1 || y < h.y0 || y > h.y1) continue
      // agents in front (lower on screen) win
      if (!best || (h.kind === 'agent' && (best.kind !== 'agent' || h.y1 > best.y1))) best = h
    }
    return best
  }

  private zoomAt(px: number, py: number, f: number): void {
    const fit = this.fitView().s
    const s2 = clamp(this.view.s * f, fit * 0.45, fit * 4.5)
    const k = s2 / this.view.s
    this.view.ox = px - (px - this.view.ox) * k
    this.view.oy = py - (py - this.view.oy) * k
    this.view.s = s2
    this.lastZoomAt = performance.now()
    this.userMoved = true
    this.target = null
  }

  private bindInput(): void {
    const cv = this.canvas
    const ptrs = new Map<number, [number, number]>()
    let pinch: { d: number; mx: number; my: number } | null = null
    let down: { x: number; y: number; moved: boolean } | null = null
    const on = <K extends keyof HTMLElementEventMap>(
      target: HTMLElement | Window,
      ev: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ) => {
      target.addEventListener(ev, fn as EventListener, opts)
      this.cleanups.push(() => target.removeEventListener(ev, fn as EventListener, opts))
    }
    const local = (e: PointerEvent | WheelEvent | MouseEvent): [number, number] => {
      const r = cv.getBoundingClientRect()
      return [e.clientX - r.left, e.clientY - r.top]
    }
    on(cv, 'pointerdown', (e) => {
      cv.setPointerCapture(e.pointerId)
      const p = local(e)
      ptrs.set(e.pointerId, p)
      pinch = null
      down = ptrs.size === 1 ? { x: p[0], y: p[1], moved: false } : null
    })
    on(cv, 'pointermove', (e) => {
      const p = local(e)
      const prev = ptrs.get(e.pointerId)
      if (!prev) {
        const h = this.hitAt(p[0], p[1])
        const id = h?.kind === 'agent' ? h.id : null
        this.scene.hovered = id
        cv.style.cursor = h ? 'pointer' : ''
        return
      }
      ptrs.set(e.pointerId, p)
      if (down && Math.hypot(p[0] - down.x, p[1] - down.y) > 5) down.moved = true
      if (ptrs.size === 1 && down?.moved) {
        this.view.ox += p[0] - prev[0]
        this.view.oy += p[1] - prev[1]
        this.userMoved = true
        this.target = null
        cv.classList.add('dragging')
      } else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()] as [[number, number], [number, number]]
        const d = Math.hypot(a[0] - b[0], a[1] - b[1])
        const mx = (a[0] + b[0]) / 2
        const my = (a[1] + b[1]) / 2
        if (pinch) {
          this.view.ox += mx - pinch.mx
          this.view.oy += my - pinch.my
          this.zoomAt(mx, my, d / pinch.d)
        }
        pinch = { d, mx, my }
      }
    })
    const end = (e: PointerEvent) => {
      const p = local(e)
      if (down && !down.moved && ptrs.size === 1) {
        const h = this.hitAt(p[0], p[1])
        if (h?.kind === 'agent') this.opts.actions.select(h.id)
        else if (h?.kind === 'room') this.opts.actions.openMeeting(h.id)
        else this.opts.actions.select(null)
      }
      ptrs.delete(e.pointerId)
      pinch = null
      down = null
      if (!ptrs.size) cv.classList.remove('dragging')
    }
    on(cv, 'pointerup', end)
    on(cv, 'pointercancel', (e) => {
      ptrs.delete(e.pointerId)
      pinch = null
      down = null
    })
    on(cv, 'pointerleave', () => {
      if (!ptrs.size) this.scene.hovered = null
    })
    on(
      cv,
      'wheel',
      (e) => {
        e.preventDefault()
        const p = local(e)
        this.zoomAt(p[0], p[1], Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)))
      },
      { passive: false },
    )
    on(cv, 'dblclick', () => this.fit(true))
    on(cv, 'keydown', (e) => {
      const step = 60
      if (e.key === '+' || e.key === '=') this.zoomAt(this.vw / 2, this.vh / 2, 1.2)
      else if (e.key === '-') this.zoomAt(this.vw / 2, this.vh / 2, 1 / 1.2)
      else if (e.key === '0') this.fit(true)
      else if (e.key === 'ArrowLeft') this.view.ox += step
      else if (e.key === 'ArrowRight') this.view.ox -= step
      else if (e.key === 'ArrowUp') this.view.oy += step
      else if (e.key === 'ArrowDown') this.view.oy -= step
      else return
      if (e.key.startsWith('Arrow')) {
        this.userMoved = true
        this.target = null
      }
      e.preventDefault()
    })
    const ro = new ResizeObserver(() => this.resize())
    ro.observe(cv)
    this.cleanups.push(() => ro.disconnect())
  }
}

function clipDoor(ctx: CanvasRenderingContext2D, L: Layout, opening: [number, number]): void {
  const z1 = L.door.z1
  const q: Pt[] = [P(0, opening[0], 0), P(0, opening[1], 0), P(0, opening[1], z1), P(0, opening[0], z1)]
  pathPoly(ctx, q)
  ctx.clip()
}

export type { CharFrame }
