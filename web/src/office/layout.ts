// Office floor plan from real state: one pod per approved machine (stable order), desks by seat, up to four
// meeting rooms along the back wall, a lounge in the back-left corner and the entrance door on the left wall.
// Pure data (no drawing): the renderer turns Furniture specs into drawables, nav.ts turns blockers into a grid.
//
// The plan grows append-only where it can: rooms extend the floor to the right and pods fill rows left to
// right, so a new room or a new machine never moves the desks that already exist (except when the pod grid
// gains a column, which only happens at a few machine counts).

import type { AgentInfo, MachineInfo } from '../../../src/shared/protocol'
import { type Box3, box3, DESK_H, FACE } from './iso'
import { hashString, prng, type Vec2 } from './math'
import { AGENT_R } from './nav'

export const LOUNGE_W = 10.8
export const ROOM_W = 9.2
export const BACK_D = 6.8
export const POD_X0 = 2.85
export const POD_Y0 = 7.8
export const CELL_W = 5.9
export const CELL_D = 6.3
export const FRONT_D = 1.9
export const MIN_PODS_W = LOUNGE_W + ROOM_W - POD_X0 - 0.15
export const MAX_ROOMS = 4
/** Chairs are stepped onto from beside them (this far to the side), never over the backrest. */
export const SIDE_APPROACH = 0.8

export type MachineIcon = 'laptop' | 'cloud' | 'server'

export interface LayoutMachine {
  deviceId: string
  name: string
  platform: string
  hostname: string
  createdAt: number
  /** Desks to provide: highest seat index in use + 1 (at least 1). */
  capacity: number
}

export interface LayoutInput {
  machines: LayoutMachine[]
  rooms: number
}

export interface Seat {
  id: string
  kind: 'desk' | 'meet' | 'stand'
  x: number
  y: number
  facing: number
  /** Where a walk ends before the hop onto the chair (equals x,y for standing spots). */
  approach: Vec2
  /** Furniture id of the table the hands rest on (desk or meeting table). */
  table?: string
  /** Desk seats: `${deviceId}#${seat}`. */
  owner?: string
  room?: number
}

export type AO = [cx: number, cy: number, rx: number, ry: number, alpha: number]

export type DeskItemKind = 'kb' | 'mug' | 'laptop' | 'tablet' | 'plant' | 'books' | 'papers' | 'duck'
export interface DeskItem {
  k: DeskItemKind
  x: number
  y: number
  /** keyboard long axis */
  a?: 'x' | 'y'
  /** laptop screen facing */
  f?: number
  c?: string
}

interface FBase {
  id: string
  box: Box3
  /** Contributes a nav footprint. */
  block: boolean
  ao?: AO
}

interface ChairProps {
  seat: string
  x: number
  y: number
  facing: number
  col: string
  style: 'desk' | 'meet'
}
interface XY {
  x: number
  y: number
}
interface CXY {
  cx: number
  cy: number
}

export type Furniture =
  | (FBase & { kind: 'desk'; x: number; y: number; w: number; d: number; owner: string; items: DeskItem[] })
  | (FBase & { kind: 'monitor'; x: number; y: number; facing: number; owner: string })
  | (FBase & ChairProps & { kind: 'chair' })
  | (FBase & ChairProps & { kind: 'chairBack' })
  | (FBase & { kind: 'divider'; x: number; y: number; w: number; d: number })
  | (FBase & XY & { kind: 'sofa' })
  | (FBase & XY & { kind: 'coffeeTable' })
  | (FBase & XY & { kind: 'counter' })
  | (FBase & XY & { kind: 'shelf' })
  | (FBase & XY & { kind: 'rack' })
  | (FBase & XY & { kind: 'bench'; w: number })
  | (FBase & XY & { kind: 'planter'; w: number })
  | (FBase & XY & { kind: 'credenza'; w: number })
  | (FBase & { kind: 'plant'; cx: number; cy: number; r: number; h: number; seed: number; big: boolean })
  | (FBase & CXY & { kind: 'lamp' })
  | (FBase & CXY & { kind: 'pouf' })
  | (FBase & CXY & { kind: 'cooler' })
  | (FBase & CXY & { kind: 'coat' })
  | (FBase & { kind: 'meetTable'; x: number; y: number; w: number; d: number; room: number })
  | (FBase & {
      kind: 'glass'
      /** 'x': pane in the plane x = c (spans y); 'y': pane in the plane y = c (spans x). */
      plane: 'x' | 'y'
      c: number
      a0: number
      a1: number
      postA: number
      postB: number
      label: boolean
      room: number
    })

export type FurnitureKind = Furniture['kind']

export interface Pod {
  deviceId: string
  name: string
  icon: MachineIcon
  hue: string
  index: number
  style: 'A' | 'B'
  capacity: number
  span: number
  /** Mat: x0, x1, y0, y1 */
  zone: [number, number, number, number]
  label: Vec2
  /** Seat ids by seat index. */
  seats: string[]
}

export interface Room {
  index: number
  x0: number
  x1: number
  y0: number
  y1: number
  door: [number, number]
  table: { x: number; y: number; w: number; d: number }
  chairs: string[]
  stands: string[]
  screen: { x0: number; x1: number; z0: number; z1: number }
  badge: Vec2
}

export interface Door {
  a0: number
  a1: number
  z1: number
  /** A step into the room: walks to and from the door pass here. */
  inside: Vec2
  /** On the threshold: characters fade in and out here while the door is open. */
  outside: Vec2
}

export interface WindowSpec {
  wall: 'x' | 'y'
  a0: number
  a1: number
  z0: number
  z1: number
}

export interface Layout {
  W: number
  D: number
  key: string
  pods: Pod[]
  rooms: Room[]
  door: Door
  windows: WindowSpec[]
  lounge: { x0: number; x1: number; y0: number; y1: number }
  /** Round rugs under decor nooks (floor decals). */
  rugs: { cx: number; cy: number; rx: number; ry: number; tone: number }[]
  furniture: Furniture[]
  seats: Map<string, Seat>
  stringLights: { wall: 'x' | 'y'; a0: number; a1: number }[]
  clock: { x: number; z: number }
  /** Nav footprints [x0, x1, y0, y1]. */
  blockers: [number, number, number, number][]
}

export const POD_HUES = [
  '#df8a6b',
  '#79ad83',
  '#7f9fd2',
  '#c58fd0',
  '#dcac4c',
  '#5fb0ab',
  '#e3889b',
  '#97a85c',
]
const CHAIR_COLS = ['#e39a7d', '#b9a3d9', '#8fc0b3', '#ecc77a', '#9db6e0', '#e7a3b4', '#a7c48c', '#d9b08c']

export const deskSeatId = (deviceId: string, seat: number): string => `desk:${deviceId}:${seat}`
export const seatOwnerKey = (deviceId: string, seat: number): string => `${deviceId}#${seat}`

export function machineIcon(m: { name: string; hostname: string; platform: string }): MachineIcon {
  const n = `${m.name} ${m.hostname}`.toLowerCase()
  if (/(^|[^a-z])(ci|runner|build|builder|server|rack|worker)([^a-z]|$)/.test(n)) return 'server'
  if (m.platform === 'linux' || /(api|cloud|vps|prod|staging|aws|gcp|ec2|azure|hetzner|droplet)/.test(n))
    return 'cloud'
  return 'laptop'
}

/** Approved machines in stable order (pairing time, then id) with the desk count each needs. */
export function layoutMachines(
  machines: Iterable<MachineInfo>,
  agents: Iterable<AgentInfo>,
): LayoutMachine[] {
  const maxSeat = new Map<string, number>()
  for (const a of agents) maxSeat.set(a.deviceId, Math.max(maxSeat.get(a.deviceId) ?? -1, a.seat))
  return [...machines]
    .filter((m) => m.status === 'approved')
    .sort((a, b) => a.createdAt - b.createdAt || (a.deviceId < b.deviceId ? -1 : 1))
    .map((m) => ({
      deviceId: m.deviceId,
      name: m.name,
      platform: m.platform,
      hostname: m.hostname,
      createdAt: m.createdAt,
      capacity: Math.min(48, Math.max(1, (maxSeat.get(m.deviceId) ?? 0) + 1)),
    }))
}

/** Rooms on the floor: enough for every live meeting (max 4) and roughly one per eight agents. */
export function roomCount(activeMeetings: number, agentCount: number): number {
  return Math.min(MAX_ROOMS, Math.max(1, activeMeetings, Math.ceil(agentCount / 8)))
}

export function podSpan(capacity: number): number {
  return Math.max(1, Math.ceil(capacity / 4))
}

/** Columns of the pod grid for a total number of cells; grows slowly so pods rarely reflow. */
export function gridColumns(totalCells: number, maxSpan: number): number {
  const c = totalCells <= 3 ? Math.max(1, totalCells) : Math.max(3, Math.ceil(Math.sqrt(totalCells * 1.4)))
  return Math.max(c, maxSpan)
}

export function layoutKey(input: LayoutInput): string {
  return `${input.rooms}|${input.machines.map((m) => `${m.deviceId}:${m.capacity}:${m.name}`).join(',')}`
}

export function buildLayout(input: LayoutInput): Layout {
  const R = Math.min(MAX_ROOMS, Math.max(1, input.rooms))
  const furniture: Furniture[] = []
  const seats = new Map<string, Seat>()
  const add = (f: Furniture): Furniture => {
    furniture.push(f)
    return f
  }
  const ao = (b: Box3, a: number, pad = 0.22): AO => [
    (b.x0 + b.x1) / 2,
    (b.y0 + b.y1) / 2,
    (b.x1 - b.x0) / 2 + pad,
    (b.y1 - b.y0) / 2 + pad,
    a,
  ]

  // ---------- pod grid ----------
  const spans = input.machines.map((m) => podSpan(m.capacity))
  const totalCells = spans.reduce((s, n) => s + n, 0)
  // The meeting rooms along the back wall fix the floor's width; the pod grid uses all of it (never more
  // columns than there are cells) instead of stacking rows and leaving the side to decor.
  const roomCols = Math.floor((LOUNGE_W + R * ROOM_W - POD_X0 - 0.15) / CELL_W)
  const cols = Math.max(gridColumns(totalCells, Math.max(1, ...spans)), Math.min(roomCols, totalCells))
  const podsW = Math.max(cols * CELL_W, MIN_PODS_W)
  const slot = podsW / cols
  const placed: { row: number; col: number }[] = []
  let row = 0
  let col = 0
  for (const span of spans) {
    if (col + span > cols) {
      row++
      col = 0
    }
    placed.push({ row, col })
    col += span
  }
  const rows = input.machines.length ? row + 1 : 1
  const W = Math.max(LOUNGE_W + R * ROOM_W, POD_X0 + podsW + 0.15)
  const D = POD_Y0 + rows * CELL_D + FRONT_D

  const chair = (
    id: string,
    kind: 'desk' | 'meet',
    x: number,
    y: number,
    facing: number,
    approach: Vec2,
    table: string,
    col: string,
    extra: Partial<Seat> = {},
  ): Seat => {
    const seat: Seat = { id, kind, x, y, facing, approach, table, ...extra }
    seats.set(id, seat)
    const c = Math.cos(facing)
    const s = Math.sin(facing)
    const seatBox = box3(x - 0.3, y - 0.3, 0.6, 0.6, 0, 0.45)
    add({
      id: `${id}:seat`,
      kind: 'chair',
      seat: id,
      x,
      y,
      facing,
      col,
      style: kind,
      box: seatBox,
      block: true,
      ao: [x, y, 0.42, 0.42, 0.55],
    })
    const bx = x - c * 0.28
    const by = y - s * 0.28
    const alongX = Math.abs(c) > 0.5
    const bb = alongX
      ? box3(bx - 0.05, by - 0.28, 0.1, 0.56, 0.45, 0.62)
      : box3(bx - 0.28, by - 0.05, 0.56, 0.1, 0.45, 0.62)
    add({
      id: `${id}:back`,
      kind: 'chairBack',
      seat: id,
      x: bx,
      y: by,
      facing,
      col,
      style: kind,
      box: bb,
      block: false,
    })
    return seat
  }

  const deskItems = (
    key: string,
    kbX: number,
    kbY: number,
    axis: 'x' | 'y',
    side: number,
    sideA: number[],
  ): DeskItem[] => {
    // side: unit offset along the desk's long axis for the two flanking items; sideA: coords of the flank row
    const rnd = prng(hashString(key))
    const set = Math.floor(rnd() * 5)
    const items: DeskItem[] = [{ k: 'kb', x: kbX, y: kbY, a: axis }]
    const at = (u: number): [number, number] =>
      axis === 'x' ? [kbX + u * side, sideA[0] ?? kbY] : [sideA[0] ?? kbX, kbY + u * side]
    const mugCols = ['#e9a07f', '#7fbcae', '#f0c36a', '#93b1dc', '#c9a0dc']
    const mugC = mugCols[Math.floor(rnd() * mugCols.length)] ?? '#e9a07f'
    const [lx, ly] = at(-0.68)
    const [rx, ry] = at(0.66)
    if (set === 0) items.push({ k: 'laptop', x: lx, y: ly }, { k: 'mug', x: rx, y: ry, c: mugC })
    else if (set === 1) items.push({ k: 'tablet', x: rx, y: ry }, { k: 'plant', x: lx, y: ly })
    else if (set === 2) items.push({ k: 'mug', x: lx, y: ly, c: mugC }, { k: 'books', x: rx, y: ry })
    else if (set === 3) items.push({ k: 'duck', x: lx, y: ly }, { k: 'mug', x: rx, y: ry, c: mugC })
    else items.push({ k: 'papers', x: lx, y: ly }, { k: 'mug', x: rx, y: ry, c: mugC })
    return items
  }

  const pods: Pod[] = []
  input.machines.forEach((m, index) => {
    const span = spans[index] ?? 1
    const pl = placed[index] ?? { row: 0, col: 0 }
    // Centre the pod in the grid slots it occupies.
    const cx0 = POD_X0 + pl.col * slot + (span * slot - span * CELL_W) / 2
    const cy0 = POD_Y0 + pl.row * CELL_D
    const style: 'A' | 'B' = index % 2 === 0 ? 'A' : 'B'
    const icon = machineIcon(m)
    const hue = POD_HUES[index % POD_HUES.length] ?? '#df8a6b'
    const podSeats: string[] = []
    const cap = m.capacity
    const clusters = Math.ceil(cap / 2)
    const zoneW = span * CELL_W - 0.15
    const single = cap <= 2
    for (let k = 0; k < clusters; k++) {
      const cell = k >> 1
      const slotIdx = k & 1
      const pairs = cap - k * 2 >= 2 ? 2 : 1
      const seatA = k * 2
      const seatB = k * 2 + 1
      const ownerA = seatOwnerKey(m.deviceId, seatA)
      const ownerB = seatOwnerKey(m.deviceId, seatB)
      if (style === 'A') {
        const dx = cx0 + cell * CELL_W + (single ? 1.3 : 0.5 + slotIdx * 2.55)
        const Y = cy0 + 1.9
        const cxm = dx + 0.95
        const deskA = `desk-${m.deviceId}-${seatA}`
        const bA = box3(dx, Y, 1.9, 0.85, 0, DESK_H)
        add({
          id: deskA,
          kind: 'desk',
          x: dx,
          y: Y,
          w: 1.9,
          d: 0.85,
          owner: ownerA,
          items: deskItems(ownerA, cxm, Y + 0.23, 'x', 1, [Y + 0.3]),
          box: bA,
          block: true,
          ao: ao(bA, 0.55, 0.25),
        })
        add({
          id: `mon-${ownerA}`,
          kind: 'monitor',
          x: cxm + 0.15,
          y: Y + 0.67,
          facing: FACE.ny,
          owner: ownerA,
          box: box3(cxm + 0.15 - 0.48, Y + 0.67 - 0.06, 0.96, 0.12, DESK_H, 0.66),
          block: false,
        })
        const sA = chair(
          deskSeatId(m.deviceId, seatA),
          'desk',
          cxm,
          Y - 0.6,
          FACE.py,
          [cxm, Y - 1.4],
          deskA,
          CHAIR_COLS[(index * 2) % CHAIR_COLS.length] ?? '#e39a7d',
          { owner: ownerA },
        )
        podSeats[seatA] = sA.id
        if (pairs === 2) {
          add({
            id: `div-${m.deviceId}-${k}`,
            kind: 'divider',
            x: dx - 0.05,
            y: Y + 0.85,
            w: 2.0,
            d: 0.1,
            box: box3(dx - 0.05, Y + 0.85, 2.0, 0.1, 0, 1.12),
            block: true,
          })
          const deskB = `desk-${m.deviceId}-${seatB}`
          const bB = box3(dx, Y + 0.95, 1.9, 0.85, 0, DESK_H)
          add({
            id: deskB,
            kind: 'desk',
            x: dx,
            y: Y + 0.95,
            w: 1.9,
            d: 0.85,
            owner: ownerB,
            items: deskItems(ownerB, cxm, Y + 1.57, 'x', -1, [Y + 1.5]),
            box: bB,
            block: true,
            ao: ao(bB, 0.55, 0.25),
          })
          add({
            id: `mon-${ownerB}`,
            kind: 'monitor',
            x: cxm,
            y: Y + 1.13,
            facing: FACE.py,
            owner: ownerB,
            box: box3(cxm - 0.48, Y + 1.13 - 0.06, 0.96, 0.12, DESK_H, 0.66),
            block: false,
          })
          const sB = chair(
            deskSeatId(m.deviceId, seatB),
            'desk',
            cxm,
            Y + 2.4,
            FACE.ny,
            [cxm, Y + 3.2],
            deskB,
            CHAIR_COLS[(index * 2 + 1) % CHAIR_COLS.length] ?? '#b9a3d9',
            { owner: ownerB },
          )
          podSeats[seatB] = sB.id
        }
      } else {
        const x0 = cx0 + cell * CELL_W + 1.85
        const yA = cy0 + (single ? 1.6 : 0.75 + slotIdx * 2.75)
        const ym = yA + 0.95
        const deskA = `desk-${m.deviceId}-${seatA}`
        const bA = box3(x0, yA, 0.85, 1.9, 0, DESK_H)
        add({
          id: deskA,
          kind: 'desk',
          x: x0,
          y: yA,
          w: 0.85,
          d: 1.9,
          owner: ownerA,
          items: deskItems(ownerA, x0 + 0.23, ym, 'y', 1, [x0 + 0.3]),
          box: bA,
          block: true,
          ao: ao(bA, 0.55, 0.25),
        })
        add({
          id: `mon-${ownerA}`,
          kind: 'monitor',
          x: x0 + 0.63,
          y: ym,
          facing: FACE.nx,
          owner: ownerA,
          box: box3(x0 + 0.63 - 0.06, ym - 0.48, 0.12, 0.96, DESK_H, 0.66),
          block: false,
        })
        const sA = chair(
          deskSeatId(m.deviceId, seatA),
          'desk',
          x0 - 0.6,
          ym,
          FACE.px,
          [x0 - 1.4, ym],
          deskA,
          CHAIR_COLS[(index * 2) % CHAIR_COLS.length] ?? '#8fc0b3',
          { owner: ownerA },
        )
        podSeats[seatA] = sA.id
        if (pairs === 2) {
          add({
            id: `div-${m.deviceId}-${k}`,
            kind: 'divider',
            x: x0 + 0.85,
            y: yA - 0.05,
            w: 0.1,
            d: 2.0,
            box: box3(x0 + 0.85, yA - 0.05, 0.1, 2.0, 0, 1.12),
            block: true,
          })
          const deskB = `desk-${m.deviceId}-${seatB}`
          const bB = box3(x0 + 0.95, yA, 0.85, 1.9, 0, DESK_H)
          add({
            id: deskB,
            kind: 'desk',
            x: x0 + 0.95,
            y: yA,
            w: 0.85,
            d: 1.9,
            owner: ownerB,
            items: deskItems(ownerB, x0 + 1.57, ym, 'y', -1, [x0 + 1.5]),
            box: bB,
            block: true,
            ao: ao(bB, 0.55, 0.25),
          })
          add({
            id: `mon-${ownerB}`,
            kind: 'monitor',
            x: x0 + 1.17,
            y: ym,
            facing: FACE.px,
            owner: ownerB,
            box: box3(x0 + 1.17 - 0.06, ym - 0.48, 0.12, 0.96, DESK_H, 0.66),
            block: false,
          })
          const sB = chair(
            deskSeatId(m.deviceId, seatB),
            'desk',
            x0 + 2.4,
            ym,
            FACE.nx,
            [x0 + 3.2, ym],
            deskB,
            CHAIR_COLS[(index * 2 + 1) % CHAIR_COLS.length] ?? '#ecc77a',
            { owner: ownerB },
          )
          podSeats[seatB] = sB.id
        }
      }
    }
    // Small pods get a prop in the free half: a rack for build boxes, a plant otherwise.
    if (single) {
      if (style === 'A') {
        const rx = cx0 + 3.55
        const ry = cy0 + 2.15
        if (icon === 'server') {
          const b = box3(rx, ry, 0.7, 0.95, 0, 1.55)
          add({
            id: `rack-${m.deviceId}`,
            kind: 'rack',
            x: rx,
            y: ry,
            box: b,
            block: true,
            ao: ao(b, 0.5, 0.15),
          })
        } else {
          const b = box3(rx + 0.6, ry + 0.1, 0.62, 0.62, 0, 1.3)
          add({
            id: `plant-${m.deviceId}`,
            kind: 'plant',
            cx: rx + 0.91,
            cy: ry + 0.41,
            r: 0.27,
            h: 1.3,
            seed: 31 + index,
            big: false,
            box: b,
            block: true,
            ao: ao(b, 0.5, 0.12),
          })
        }
      } else {
        const rx = cx0 + 2.3
        const ry = cy0 + 4.1
        if (icon === 'server') {
          const b = box3(rx, ry, 0.95, 0.7, 0, 1.55)
          add({
            id: `rack-${m.deviceId}`,
            kind: 'rack',
            x: rx,
            y: ry,
            box: b,
            block: true,
            ao: ao(b, 0.5, 0.15),
          })
        } else {
          const b = box3(rx + 0.2, ry, 0.62, 0.62, 0, 1.3)
          add({
            id: `plant-${m.deviceId}`,
            kind: 'plant',
            cx: rx + 0.51,
            cy: ry + 0.31,
            r: 0.27,
            h: 1.3,
            seed: 31 + index,
            big: false,
            box: b,
            block: true,
            ao: ao(b, 0.5, 0.12),
          })
        }
      }
    }
    pods.push({
      deviceId: m.deviceId,
      name: m.name,
      icon,
      hue,
      index,
      style,
      capacity: cap,
      span,
      zone: [cx0, cx0 + zoneW, cy0, cy0 + 5.75],
      label: [cx0 + 0.35, cy0 + 5.43],
      seats: podSeats,
    })
  })

  // ---------- decor in unused grid cells ----------
  // Rooms widen the floor without moving desks, so the grid can end short of the right edge; fill free
  // cells with small nooks instead of bare tiles. Decor never claims a cell a pod uses.
  const rugs: Layout['rugs'] = []
  const used = new Set<string>()
  placed.forEach((pl, i) => {
    for (let c = 0; c < (spans[i] ?? 1); c++) used.add(`${pl.row}:${pl.col + c}`)
  })
  const fillCols = Math.max(cols, Math.floor((W - POD_X0 - 0.15) / slot))
  let nook = 0
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < fillCols; c++) {
      if (used.has(`${r}:${c}`)) continue
      const cx0 = POD_X0 + c * slot + (slot - CELL_W) / 2
      if (cx0 + CELL_W > W - 0.1) continue
      const cy0 = POD_Y0 + r * CELL_D
      const kind = nook++ % 2
      if (kind === 0) {
        rugs.push({ cx: cx0 + 2.95, cy: cy0 + 2.85, rx: 2.0, ry: 1.7, tone: nook })
        const tb = box3(cx0 + 2.35, cy0 + 2.4, 1.2, 0.95, 0, 0.36)
        add({
          id: `nookTable-${r}-${c}`,
          kind: 'coffeeTable',
          x: cx0 + 2.35,
          y: cy0 + 2.4,
          box: tb,
          block: true,
          ao: ao(tb, 0.45, 0.2),
        })
        const p1 = box3(cx0 + 1.05, cy0 + 2.5, 0.8, 0.8, 0, 0.38)
        add({
          id: `nookPouf1-${r}-${c}`,
          kind: 'pouf',
          cx: cx0 + 1.45,
          cy: cy0 + 2.9,
          box: p1,
          block: true,
          ao: ao(p1, 0.45, 0.12),
        })
        const p2 = box3(cx0 + 4.05, cy0 + 2.2, 0.8, 0.8, 0, 0.38)
        add({
          id: `nookPouf2-${r}-${c}`,
          kind: 'pouf',
          cx: cx0 + 4.45,
          cy: cy0 + 2.6,
          box: p2,
          block: true,
          ao: ao(p2, 0.45, 0.12),
        })
        const pl1 = box3(cx0 + 0.45, cy0 + 0.55, 0.66, 0.66, 0, 1.7)
        add({
          id: `nookPlant-${r}-${c}`,
          kind: 'plant',
          cx: cx0 + 0.78,
          cy: cy0 + 0.88,
          r: 0.3,
          h: 1.7,
          seed: 51 + r * 7 + c,
          big: true,
          box: pl1,
          block: true,
          ao: ao(pl1, 0.5, 0.15),
        })
        const pl2 = box3(cx0 + 4.9, cy0 + 4.6, 0.6, 0.6, 0, 1.15)
        add({
          id: `nookPlant2-${r}-${c}`,
          kind: 'plant',
          cx: cx0 + 5.2,
          cy: cy0 + 4.9,
          r: 0.26,
          h: 1.15,
          seed: 61 + r * 5 + c,
          big: false,
          box: pl2,
          block: true,
          ao: ao(pl2, 0.5, 0.12),
        })
      } else {
        const pt = box3(cx0 + 1.2, cy0 + 1.4, 3.2, 0.62, 0, 0.42)
        add({
          id: `gardenPlanter-${r}-${c}`,
          kind: 'planter',
          x: cx0 + 1.2,
          y: cy0 + 1.4,
          w: 3.2,
          box: pt,
          block: true,
          ao: ao(pt, 0.45, 0.15),
        })
        const bn = box3(cx0 + 1.5, cy0 + 3.5, 2.6, 0.62, 0, 0.42)
        add({
          id: `gardenBench-${r}-${c}`,
          kind: 'bench',
          x: cx0 + 1.5,
          y: cy0 + 3.5,
          w: 2.6,
          box: bn,
          block: true,
          ao: ao(bn, 0.45, 0.15),
        })
        const pl = box3(cx0 + 4.75, cy0 + 3.4, 0.66, 0.66, 0, 1.6)
        add({
          id: `gardenPlant-${r}-${c}`,
          kind: 'plant',
          cx: cx0 + 5.08,
          cy: cy0 + 3.73,
          r: 0.3,
          h: 1.6,
          seed: 71 + r * 3 + c,
          big: true,
          box: pl,
          block: true,
          ao: ao(pl, 0.5, 0.15),
        })
        const sh = box3(cx0 + 0.3, cy0 + 3.3, 0.6, 0.6, 0, 1.0)
        add({
          id: `gardenPlant2-${r}-${c}`,
          kind: 'plant',
          cx: cx0 + 0.6,
          cy: cy0 + 3.6,
          r: 0.25,
          h: 1.0,
          seed: 81 + r + c,
          big: false,
          box: sh,
          block: true,
          ao: ao(sh, 0.5, 0.12),
        })
      }
    }
  }

  // ---------- meeting rooms ----------
  const rooms: Room[] = []
  const GH = 2.32
  const splitSpan = (a: number, b: number, len: number): [number, number][] => {
    const n = Math.max(1, Math.round((b - a) / len))
    const out: [number, number][] = []
    for (let i = 0; i < n; i++) out.push([a + ((b - a) * i) / n, a + ((b - a) * (i + 1)) / n])
    return out
  }
  for (let i = 0; i < R; i++) {
    const rx = LOUNGE_W + i * ROOM_W
    const x1 = rx + ROOM_W
    const door: [number, number] = [rx + 0.5, rx + 2.1]
    const tableId = `meetTable-${i}`
    const tb = box3(rx + 2.7, 2.6, 3.6, 1.4, 0, DESK_H)
    add({
      id: tableId,
      kind: 'meetTable',
      x: rx + 2.7,
      y: 2.6,
      w: 3.6,
      d: 1.4,
      room: i,
      box: tb,
      block: true,
      ao: ao(tb, 0.55, 0.3),
    })
    const mc = '#efe1cc'
    const chairs = [
      chair(`room:${i}:n1`, 'meet', rx + 3.6, 1.85, FACE.py, [rx + 3.6, 1.05], tableId, mc, { room: i }),
      chair(`room:${i}:n2`, 'meet', rx + 5.4, 1.85, FACE.py, [rx + 5.4, 1.05], tableId, mc, { room: i }),
      chair(`room:${i}:w`, 'meet', rx + 1.95, 3.3, FACE.px, [rx + 1.75, 4.4], tableId, mc, { room: i }),
      chair(`room:${i}:s1`, 'meet', rx + 3.6, 4.75, FACE.ny, [rx + 3.6, 5.55], tableId, mc, { room: i }),
      chair(`room:${i}:s2`, 'meet', rx + 5.4, 4.75, FACE.ny, [rx + 5.4, 5.55], tableId, mc, { room: i }),
      chair(`room:${i}:e`, 'meet', rx + 7.05, 3.3, FACE.nx, [rx + 7.85, 3.3], tableId, mc, { room: i }),
    ].map((s) => s.id)
    const tcx = rx + 4.5
    const tcy = 3.3
    const stands = (
      [
        [rx + 1.25, 1.35],
        [rx + 7.9, 1.55],
        [rx + 2.6, 5.95],
        [rx + 6.6, 5.95],
      ] as const
    ).map(([sx, sy], k) => {
      const id = `stand:${i}:${k}`
      seats.set(id, {
        id,
        kind: 'stand',
        x: sx,
        y: sy,
        facing: Math.atan2(tcy - sy, tcx - sx),
        approach: [sx, sy],
        room: i,
      })
      return id
    })
    const cb = box3(rx + 5.85, 0.22, 2.7, 0.5, 0, 0.62)
    add({
      id: `credenza-${i}`,
      kind: 'credenza',
      x: rx + 5.85,
      y: 0.22,
      w: 2.7,
      box: cb,
      block: true,
      ao: ao(cb, 0.45, 0.12),
    })
    const pb = box3(rx + 8.3, 5.85, 0.6, 0.6, 0, 1.25)
    add({
      id: `roomPlant-${i}`,
      kind: 'plant',
      cx: rx + 8.6,
      cy: 6.15,
      r: 0.27,
      h: 1.25,
      seed: 11 + i * 7,
      big: false,
      box: pb,
      block: true,
      ao: ao(pb, 0.5, 0.12),
    })
    // glass: west wall (shared with the previous room), south wall with the doorway
    for (const [a0, a1] of splitSpan(0, BACK_D, 1.15)) {
      add({
        id: `glassW-${i}-${a0.toFixed(2)}`,
        kind: 'glass',
        plane: 'x',
        c: rx,
        a0,
        a1,
        postA: a0 === 0 ? 0.09 : 0.03,
        postB: a1 >= BACK_D - 0.01 ? 0.09 : 0,
        label: false,
        room: i,
        box: box3(rx - 0.04, a0, 0.08, a1 - a0, 0, GH),
        block: true,
      })
    }
    const south: [number, number][] = [[rx, door[0]], ...splitSpan(door[1], x1, 1.18)]
    for (const [a0, a1] of south) {
      const isLeft = a0 === rx
      const afterDoor = a0 === door[1]
      add({
        id: `glassS-${i}-${a0.toFixed(2)}`,
        kind: 'glass',
        plane: 'y',
        c: BACK_D,
        a0,
        a1,
        postA: isLeft ? 0.09 : afterDoor ? 0.1 : 0.03,
        postB: a1 === door[0] ? 0.1 : a1 >= x1 - 0.01 ? 0.09 : 0,
        label: afterDoor,
        room: i,
        box: box3(a0, BACK_D - 0.04, a1 - a0, 0.08, 0, GH),
        block: true,
      })
    }
    if (i === R - 1 && x1 < W - 0.05) {
      for (const [a0, a1] of splitSpan(0, BACK_D, 1.15)) {
        add({
          id: `glassE-${i}-${a0.toFixed(2)}`,
          kind: 'glass',
          plane: 'x',
          c: x1,
          a0,
          a1,
          postA: a0 === 0 ? 0.09 : 0.03,
          postB: a1 >= BACK_D - 0.01 ? 0.09 : 0,
          label: false,
          room: i,
          box: box3(x1 - 0.04, a0, 0.08, a1 - a0, 0, GH),
          block: true,
        })
      }
    }
    rooms.push({
      index: i,
      x0: rx,
      x1,
      y0: 0,
      y1: BACK_D,
      door,
      table: { x: rx + 2.7, y: 2.6, w: 3.6, d: 1.4 },
      chairs,
      stands,
      screen: { x0: rx + 4.9, x1: rx + 8.75, z0: 1.0, z1: 2.32 },
      badge: [rx + 8.1, 0],
    })
  }

  // ---------- lounge (back-left corner), as in the art direction ----------
  const fixed = (f: Furniture): void => {
    add(f)
  }
  const sofaB = box3(0.32, 1.75, 1.05, 3.0, 0, 0.95)
  fixed({ id: 'sofa', kind: 'sofa', x: 0.32, y: 1.75, box: sofaB, block: true, ao: ao(sofaB, 0.6, 0.25) })
  const ctB = box3(2.45, 2.75, 1.2, 0.95, 0, 0.36)
  fixed({
    id: 'coffeeTable',
    kind: 'coffeeTable',
    x: 2.45,
    y: 2.75,
    box: ctB,
    block: true,
    ao: ao(ctB, 0.45, 0.2),
  })
  const coB = box3(1.6, 0.22, 2.95, 0.78, 0, 0.92)
  fixed({ id: 'counter', kind: 'counter', x: 1.6, y: 0.22, box: coB, block: true, ao: ao(coB, 0.5, 0.18) })
  const plB = box3(0.42, 0.42, 0.66, 0.66, 0, 1.95)
  fixed({
    id: 'plantBig',
    kind: 'plant',
    cx: 0.75,
    cy: 0.75,
    r: 0.33,
    h: 1.95,
    seed: 3,
    big: true,
    box: plB,
    block: true,
    ao: ao(plB, 0.55, 0.15),
  })
  const laB = box3(0.55, 5.15, 0.4, 0.4, 0, 1.9)
  fixed({ id: 'lamp', kind: 'lamp', cx: 0.75, cy: 5.35, box: laB, block: true, ao: ao(laB, 0.35, 0.15) })
  const poB = box3(4.55, 2.55, 0.8, 0.8, 0, 0.38)
  fixed({ id: 'pouf', kind: 'pouf', cx: 4.95, cy: 2.95, box: poB, block: true, ao: ao(poB, 0.45, 0.12) })
  const cuB = box3(5.0, 0.3, 0.55, 0.55, 0, 1.5)
  fixed({ id: 'cooler', kind: 'cooler', cx: 5.27, cy: 0.57, box: cuB, block: true, ao: ao(cuB, 0.45, 0.15) })
  const shB = box3(8.9, 0.22, 1.55, 0.5, 0, 1.32)
  fixed({ id: 'shelf', kind: 'shelf', x: 8.9, y: 0.22, box: shB, block: true, ao: ao(shB, 0.45, 0.12) })

  // ---------- door, windows, front decor ----------
  const doorA0 = D - 3.75
  const door: Door = {
    a0: doorA0,
    a1: doorA0 + 1.6,
    z1: 2.08,
    inside: [0.85, doorA0 + 0.8],
    outside: [0.12, doorA0 + 0.8],
  }
  const coatY = doorA0 - 1.75
  const coB2 = box3(0.35, coatY, 0.5, 0.5, 0, 1.75)
  fixed({
    id: 'coat',
    kind: 'coat',
    cx: 0.6,
    cy: coatY + 0.25,
    box: coB2,
    block: true,
    ao: ao(coB2, 0.35, 0.12),
  })
  const fy = D - 1.05
  const p1 = box3(0.32, fy, 0.66, 0.66, 0, 1.7)
  fixed({
    id: 'plantFrontL',
    kind: 'plant',
    cx: 0.65,
    cy: fy + 0.33,
    r: 0.3,
    h: 1.7,
    seed: 7,
    big: true,
    box: p1,
    block: true,
    ao: ao(p1, 0.5, 0.15),
  })
  const benchB = box3(6.0, fy + 0.05, 2.6, 0.62, 0, 0.42)
  fixed({
    id: 'bench',
    kind: 'bench',
    x: 6.0,
    y: fy + 0.05,
    w: 2.6,
    box: benchB,
    block: true,
    ao: ao(benchB, 0.45, 0.15),
  })
  for (let px = 12.4, k = 0; px + 3.2 < W - 1.6; px += 9.6, k++) {
    const b = box3(px, fy + 0.05, 3.2, 0.62, 0, 0.42)
    fixed({
      id: `planter-${k}`,
      kind: 'planter',
      x: px,
      y: fy + 0.05,
      w: 3.2,
      box: b,
      block: true,
      ao: ao(b, 0.45, 0.15),
    })
  }
  const p2 = box3(W - 1.0, fy, 0.66, 0.66, 0, 1.15)
  fixed({
    id: 'plantFrontR',
    kind: 'plant',
    cx: W - 0.67,
    cy: fy + 0.33,
    r: 0.26,
    h: 1.15,
    seed: 5,
    big: false,
    box: p2,
    block: true,
    ao: ao(p2, 0.5, 0.12),
  })

  const windows: WindowSpec[] = [
    { wall: 'y', a0: 1.45, a1: 4.45, z0: 1.12, z1: 2.3 },
    { wall: 'y', a0: 5.35, a1: 8.55, z0: 1.12, z1: 2.3 },
  ]
  for (const r of rooms) windows.push({ wall: 'y', a0: r.x0 + 0.65, a1: r.x0 + 3.95, z0: 1.12, z1: 2.3 })
  for (let a = 1.65; a + 3.1 < doorA0 - 0.6; a += 4.5)
    windows.push({ wall: 'x', a0: a, a1: a + 3.1, z0: 1.12, z1: 2.3 })

  const blockers: [number, number, number, number][] = []
  for (const f of furniture) if (f.block) blockers.push([f.box.x0, f.box.x1, f.box.y0, f.box.y1])

  // Walks end beside a chair, on its roomier side, so sitting down and standing up step sideways off the
  // seat and never pass through the backrest. Chairs boxed in on both sides keep the approach from behind.
  for (const seat of seats.values()) {
    if (seat.kind === 'stand') continue
    const side = sideApproach(seat, blockers, W, D)
    if (side) seat.approach = side
  }

  return {
    W,
    D,
    key: layoutKey(input),
    pods,
    rooms,
    door,
    windows,
    lounge: { x0: 0, x1: LOUNGE_W, y0: 0, y1: BACK_D },
    rugs,
    furniture,
    seats,
    stringLights: [
      { wall: 'y', a0: 0.4, a1: LOUNGE_W - 0.4 },
      { wall: 'x', a0: 0.4, a1: doorA0 - 0.65 },
    ],
    clock: { x: 9.7, z: 2.0 },
    blockers,
  }
}

/** Distance from a point to the nearest blocker footprint. */
function clearance(
  x: number,
  y: number,
  blockers: readonly (readonly [number, number, number, number])[],
): number {
  let best = Number.POSITIVE_INFINITY
  for (const [x0, x1, y0, y1] of blockers) {
    const dx = Math.max(x0 - x, 0, x - x1)
    const dy = Math.max(y0 - y, 0, y - y1)
    best = Math.min(best, Math.hypot(dx, dy))
  }
  return best
}

function sideApproach(
  seat: Seat,
  blockers: readonly (readonly [number, number, number, number])[],
  W: number,
  D: number,
): Vec2 | null {
  const c = Math.cos(seat.facing)
  const s = Math.sin(seat.facing)
  let best: Vec2 | null = null
  let bestScore = Number.NEGATIVE_INFINITY
  for (const sgn of [1, -1]) {
    // A little behind the seat line as well, the way people step out from a desk.
    const x = seat.x - s * SIDE_APPROACH * sgn - c * 0.1
    const y = seat.y + c * SIDE_APPROACH * sgn - s * 0.1
    if (x < 0.5 || y < 0.5 || x > W - 0.5 || y > D - 0.5) continue
    if (seat.room !== undefined && y > BACK_D - 0.5) continue
    const cl = clearance(x, y, blockers)
    if (cl < AGENT_R + 0.06) continue
    const score = Math.min(cl, 0.9) + sgn * 0.01
    if (score > bestScore) {
      bestScore = score
      best = [x, y]
    }
  }
  return best
}
