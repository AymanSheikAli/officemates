// Small numeric helpers shared by the layout, motion and drawing code. Pure, DOM-free.

export const TAU = Math.PI * 2

export const clamp = (v: number, a: number, b: number): number => Math.min(Math.max(v, a), b)
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
export const inv = (a: number, b: number, v: number): number => clamp((v - a) / (b - a), 0, 1)

export const smooth = (t: number): number => {
  const u = clamp(t, 0, 1)
  return u * u * (3 - 2 * u)
}
export const easeOut = (t: number): number => 1 - (1 - clamp(t, 0, 1)) ** 3
export const easeInOut = (t: number): number => {
  const u = clamp(t, 0, 1)
  return u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2
}
/** Overshoots a little before settling: the pop used for bubbles, chips and cards. */
export const easeBack = (t: number): number => {
  const u = clamp(t, 0, 1)
  const c = 1.8
  return 1 + (c + 1) * (u - 1) ** 3 + c * (u - 1) ** 2
}

/** Shortest-path angle interpolation. */
export const angLerp = (a: number, b: number, t: number): number =>
  a + (((((b - a + Math.PI) % TAU) + TAU) % TAU) - Math.PI) * t

export const hash = (n: number): number => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

/** Sine wave at `hz` cycles per second. */
export const wave = (t: number, hz: number, ph = 0): number => Math.sin(t * hz * TAU + ph)

/** Deterministic PRNG (mulberry32): same seed, same sequence. */
export function prng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** FNV-1a: stable 32-bit hash of a string (agent looks, seeded decor). */
export function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

export type Vec2 = readonly [number, number]

export const dist2 = (a: Vec2, b: Vec2): number => Math.hypot(b[0] - a[0], b[1] - a[1])
