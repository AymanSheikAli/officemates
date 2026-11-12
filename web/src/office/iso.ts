// Isometric projection and world constants. World units are floor tiles: x runs screen right-down,
// y runs screen left-down, z is up. 2:1 dimetric; a unit tile is TW x TH px at zoom 1. Pure.

export const TW = 64
export const TH = 32
export const ZH = 39
export const HX = TW / 2
export const HY = TH / 2

export const WALL_H = 2.7
export const WALL_T = 0.3
export const SLAB = 0.42
export const SEAT_H = 0.45
export const DESK_H = 0.72

/** Facing angles: +x, +y, -x, -y. Facing +x or +y shows the face to the camera. */
export const FACE = { px: 0, py: Math.PI / 2, nx: Math.PI, ny: -Math.PI / 2 } as const

export type Pt = [number, number]

export const isoX = (x: number, y: number): number => (x - y) * HX
export const isoY = (x: number, y: number, z = 0): number => (x + y) * HY - z * ZH
export const P = (x: number, y: number, z = 0): Pt => [(x - y) * HX, (x + y) * HY - z * ZH]

export interface Box3 {
  x0: number
  x1: number
  y0: number
  y1: number
  z0: number
  z1: number
}

export const box3 = (x0: number, y0: number, w: number, d: number, z0: number, h: number): Box3 => ({
  x0,
  x1: x0 + w,
  y0,
  y1: y0 + d,
  z0,
  z1: z0 + h,
})

export interface Rect {
  x0: number
  x1: number
  y0: number
  y1: number
}

/** Screen-space bounding rect (iso px, zoom 1) of a world box. */
export function boxScreenRect(b: Box3): Rect {
  return {
    x0: (b.x0 - b.y1) * HX,
    x1: (b.x1 - b.y0) * HX,
    y0: (b.x0 + b.y0) * HY - b.z1 * ZH,
    y1: (b.x1 + b.y1) * HY - b.z0 * ZH,
  }
}
