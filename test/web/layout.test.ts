import { describe, expect, it } from 'vitest'
import type { AgentInfo, MachineInfo, Meeting } from '../../src/shared/protocol'
import { DEFAULT_POLICY } from '../../src/shared/protocol'
import { Director } from '../../web/src/office/director'
import {
  buildLayout,
  deskSeatId,
  gridColumns,
  type Layout,
  type LayoutMachine,
  layoutMachines,
  MAX_ROOMS,
  roomCount,
} from '../../web/src/office/layout'
import { buildNav, findPath, lineFree, navFree } from '../../web/src/office/nav'
import { initialState, type OfficeState } from '../../web/src/state/reducer'

const T0 = Date.UTC(2026, 10, 12, 10, 0, 0)

function machines(n: number, capacity = 2): LayoutMachine[] {
  return Array.from({ length: n }, (_, i) => ({
    deviceId: `d_${String(i).padStart(16, '0')}`,
    name: `m${i}`,
    platform: i % 3 === 1 ? 'linux' : 'darwin',
    hostname: i % 3 === 2 ? `ci-runner-${i}` : `host-${i}`,
    createdAt: T0 + i,
    capacity: typeof capacity === 'number' ? capacity : 2,
  }))
}

type R = [number, number, number, number]
const overlap = (a: R, b: R) => a[0] < b[1] && b[0] < a[1] && a[2] < b[3] && b[2] < a[3]

function deskRects(L: Layout): R[] {
  return L.furniture.filter((f) => f.kind === 'desk').map((f) => [f.box.x0, f.box.x1, f.box.y0, f.box.y1])
}

describe('office layout', () => {
  it('gives every approved machine one pod, in pairing order', () => {
    const L = buildLayout({ machines: machines(3), rooms: 1 })
    expect(L.pods.map((p) => p.name)).toEqual(['m0', 'm1', 'm2'])
    expect(L.pods.map((p) => p.icon)).toEqual(['laptop', 'cloud', 'server'])
    expect(L.rooms).toHaveLength(1)
    expect(L.W).toBeGreaterThanOrEqual(20)
  })

  it('has a desk seat for every seat index and keeps seats stable', () => {
    const L = buildLayout({ machines: machines(2, 5), rooms: 1 })
    for (const p of L.pods) {
      expect(p.capacity).toBe(5)
      for (let s = 0; s < 5; s++) expect(L.seats.get(deskSeatId(p.deviceId, s))).toBeDefined()
    }
    const again = buildLayout({ machines: machines(2, 5), rooms: 1 })
    expect(again.key).toBe(L.key)
    const a = L.seats.get(deskSeatId('d_0000000000000001', 3))
    const b = again.seats.get(deskSeatId('d_0000000000000001', 3))
    expect([a?.x, a?.y]).toEqual([b?.x, b?.y])
  })

  it('grows a grid of pods for many machines without overlaps', () => {
    for (const n of [1, 2, 4, 7, 12, 20]) {
      const L = buildLayout({ machines: machines(n, n % 2 ? 3 : 2), rooms: roomCount(2, n * 2) })
      expect(L.pods).toHaveLength(n)
      const zones = L.pods.map((p) => p.zone as R)
      for (let i = 0; i < zones.length; i++)
        for (let j = i + 1; j < zones.length; j++)
          expect(overlap(zones[i] as R, zones[j] as R), `pods ${i} ${j} of ${n}`).toBe(false)
      const desks = deskRects(L)
      for (let i = 0; i < desks.length; i++)
        for (let j = i + 1; j < desks.length; j++) expect(overlap(desks[i] as R, desks[j] as R)).toBe(false)
      // everything stays on the floor and pods never reach into the meeting rooms
      for (const f of L.furniture) {
        expect(f.box.x0).toBeGreaterThanOrEqual(0)
        expect(f.box.x1).toBeLessThanOrEqual(L.W + 1e-6)
        expect(f.box.y1).toBeLessThanOrEqual(L.D + 1e-6)
      }
      for (const p of L.pods) expect(p.zone[2]).toBeGreaterThan(L.rooms[0]?.y1 ?? 0)
    }
  })

  it('keeps existing desks in place when a meeting room is added', () => {
    const one = buildLayout({ machines: machines(3), rooms: 1 })
    const two = buildLayout({ machines: machines(3), rooms: 2 })
    expect(two.rooms).toHaveLength(2)
    expect(two.W).toBeGreaterThan(one.W)
    for (const [id, seat] of one.seats) {
      if (!id.startsWith('desk:')) continue
      expect(two.seats.get(id)?.x).toBeCloseTo(seat.x)
      expect(two.seats.get(id)?.y).toBeCloseTo(seat.y)
    }
  })

  it('caps meeting rooms at four and grows columns slowly', () => {
    expect(roomCount(9, 3)).toBe(MAX_ROOMS)
    expect(roomCount(0, 3)).toBe(1)
    expect(roomCount(2, 3)).toBe(2)
    expect(gridColumns(3, 1)).toBe(3)
    expect(gridColumns(6, 1)).toBe(3)
    expect(gridColumns(12, 1)).toBe(5)
  })

  it('steps onto every chair from beside it, never over the backrest', () => {
    for (const n of [1, 3, 5, 8]) {
      const L = buildLayout({ machines: machines(n, n % 2 ? 3 : 4), rooms: roomCount(4, n * 3) })
      const backs = new Map(
        L.furniture.filter((f) => f.kind === 'chairBack').map((f) => [(f as { seat: string }).seat, f.box]),
      )
      let beside = 0
      let seats = 0
      for (const s of L.seats.values()) {
        if (s.kind === 'stand') continue
        seats++
        const fx = Math.cos(s.facing)
        const fy = Math.sin(s.facing)
        const dx = s.approach[0] - s.x
        const dy = s.approach[1] - s.y
        // not from behind: the approach is to the side (at most a little behind the seat line)
        if (dx * fx + dy * fy > -0.25) beside++
        // the step from the approach to the seat never passes through the backrest
        const b = backs.get(s.id)
        if (!b) continue
        for (let u = 0; u <= 1; u += 0.02) {
          const x = s.approach[0] + (s.x - s.approach[0]) * u
          const y = s.approach[1] + (s.y - s.approach[1]) * u
          const inside = x > b.x0 + 0.02 && x < b.x1 - 0.02 && y > b.y0 + 0.02 && y < b.y1 - 0.02
          expect(inside, `${s.id} at u=${u.toFixed(2)}`).toBe(false)
        }
      }
      expect(beside / seats, `machines ${n}`).toBeGreaterThan(0.9)
    }
  })

  it('lets the pod grid use the width the meeting rooms give the floor', () => {
    // 8 machines, 10 cells, 4 rooms: one wide band of pods instead of a tall block beside decor
    const ms = machines(8, 3)
    ms[0] = { ...(ms[0] as LayoutMachine), capacity: 6 }
    ms[1] = { ...(ms[1] as LayoutMachine), capacity: 5 }
    const L = buildLayout({ machines: ms, rooms: 4 })
    const rows = new Set(L.pods.map((p) => p.zone[2].toFixed(2)))
    expect(rows.size).toBe(2)
    const nooks = L.furniture.filter((f) => f.id.startsWith('nook') || f.id.startsWith('garden')).length
    expect(nooks).toBeLessThan(25)
    // the small office keeps its single centred row
    expect(new Set(buildLayout({ machines: machines(3), rooms: 1 }).pods.map((p) => p.zone[2])).size).toBe(1)
  })

  it('reaches every seat and the door from every other seat', () => {
    const L = buildLayout({ machines: machines(5, 3), rooms: 2 })
    const nav = buildNav(L)
    expect(navFree(nav, L.door.inside[0], L.door.inside[1])).toBe(true)
    const targets = [...L.seats.values()]
    for (const s of targets) {
      const p = findPath(nav, L.door.inside, s.approach)
      const end = p.pts[p.pts.length - 1]
      expect(end).toEqual(s.approach)
      // no shortcut through furniture: interior legs stay walkable
      for (let i = 1; i < p.pts.length - 2; i++)
        expect(lineFree(nav, p.pts[i] as [number, number], p.pts[i + 1] as [number, number]), s.id).toBe(true)
      expect(p.len).toBeLessThan(L.W + L.D + 12)
    }
  })
})

describe('director room assignment', () => {
  function state(n: number): { s: OfficeState; agents: AgentInfo[] } {
    const ms: MachineInfo[] = machines(n, 2).map((m) => ({
      deviceId: m.deviceId,
      name: m.name,
      hostname: m.hostname,
      platform: m.platform,
      publicKey: 'A'.repeat(43),
      fingerprint: 'x',
      status: 'approved',
      online: true,
      version: '0',
      createdAt: m.createdAt,
      lastSeenAt: T0,
    }))
    const agents: AgentInfo[] = ms.flatMap((m, i) =>
      [0, 1].map((seat) => ({
        agentId: `a_${String(i * 2 + seat).padStart(16, '0')}`,
        name: `ag${i * 2 + seat}`,
        vendor: 'claude-code' as const,
        mode: 'interactive' as const,
        capabilities: { tools: true },
        deviceId: m.deviceId,
        handle: `ag@${m.name}`,
        online: true,
        status: { state: 'idle' as const, since: T0 },
        seat,
        level: 'collaborate' as const,
        lastSeenAt: T0,
      })),
    )
    const s: OfficeState = {
      ...initialState(),
      ready: true,
      machines: new Map(ms.map((m) => [m.deviceId, m])),
      agents: new Map(agents.map((a) => [a.agentId, a])),
      policy: DEFAULT_POLICY,
    }
    return { s, agents }
  }
  const meet = (idx: number, members: AgentInfo[], status: Meeting['status'] = 'active'): Meeting => ({
    meetingId: `r_${String(idx).padStart(26, '0')}`,
    topic: `m${idx}`,
    createdBy: { kind: 'system' },
    createdAt: T0 + idx,
    status,
    members: members.map((a) => ({ kind: 'agent', id: a.agentId, joinedAt: T0 + idx })),
    turns: 0,
    maxTurns: 40,
    deadline: T0 + 1e6,
    lastMessageAt: T0,
  })

  it('assigns up to four rooms, keeps assignments sticky, and seats members in their room', () => {
    const { s, agents } = state(6)
    const ms = [0, 1, 2, 3, 4].map((i) => meet(i, agents.slice(i * 2, i * 2 + 2)))
    const withMeetings: OfficeState = { ...s, meetings: new Map(ms.map((m) => [m.meetingId, m])) }
    const L = buildLayout({
      machines: layoutMachines(withMeetings.machines.values(), withMeetings.agents.values()),
      rooms: roomCount(5, 12),
    })
    expect(L.rooms).toHaveLength(4)
    const d = new Director()
    const placed = d.place(withMeetings, L)
    expect([...d.roomOf.values()].sort()).toEqual([0, 1, 2, 3])
    for (let i = 0; i < 4; i++) {
      for (const a of agents.slice(i * 2, i * 2 + 2)) {
        const p = placed.get(a.agentId)
        expect(p?.where).toBe('meeting')
        expect(p?.room).toBe(d.roomOf.get(ms[i]?.meetingId ?? ''))
        expect(p?.spot?.id).toMatch(new RegExp(`^(room|stand):${p?.room}:`))
      }
    }
    // the fifth meeting has no room: its members attend from their desks
    for (const a of agents.slice(8, 10)) expect(placed.get(a.agentId)?.where).toBe('desk')
    // ending meeting 1 frees its room for meeting 4, the others keep theirs
    const before = new Map(d.roomOf)
    const ended = new Map(withMeetings.meetings)
    ended.set(ms[1]?.meetingId ?? '', { ...(ms[1] as Meeting), status: 'ended' })
    d.place({ ...withMeetings, meetings: ended }, L)
    for (const i of [0, 2, 3])
      expect(d.roomOf.get(ms[i]?.meetingId ?? '')).toBe(before.get(ms[i]?.meetingId ?? ''))
    expect(d.roomOf.get(ms[4]?.meetingId ?? '')).toBe(before.get(ms[1]?.meetingId ?? ''))
  })

  it('sends offline agents away and others to their own desk', () => {
    const { s, agents } = state(2)
    const off = { ...(agents[1] as AgentInfo), online: false }
    const st: OfficeState = { ...s, agents: new Map(s.agents).set(off.agentId, off) }
    const L = buildLayout({ machines: layoutMachines(st.machines.values(), st.agents.values()), rooms: 1 })
    const placed = new Director().place(st, L)
    expect(placed.get(off.agentId)?.spot).toBeNull()
    const a0 = agents[0] as AgentInfo
    expect(placed.get(a0.agentId)?.spot?.id).toBe(deskSeatId(a0.deviceId, a0.seat))
  })

  it('puts overflow members on standing spots, then back at their desks', () => {
    const { s, agents } = state(6)
    const big = meet(0, agents)
    const L = buildLayout({ machines: layoutMachines(s.machines.values(), s.agents.values()), rooms: 1 })
    const placed = new Director().place({ ...s, meetings: new Map([[big.meetingId, big]]) }, L)
    const where = agents.map((a) => placed.get(a.agentId)?.spot?.id ?? '')
    expect(where.filter((w) => w.startsWith('room:0:'))).toHaveLength(6)
    expect(where.filter((w) => w.startsWith('stand:0:'))).toHaveLength(4)
    expect(where.filter((w) => w.startsWith('desk:'))).toHaveLength(2)
    expect(new Set(where).size).toBe(agents.length)
  })
})
