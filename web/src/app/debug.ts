// window.__officemates: a small read-mostly handle for end-to-end tests and screenshots. It exposes no
// secrets (the session cookie is HttpOnly) and only steers the fixture clock, never the live hub.

import { SimClock } from '../office/clock'
import type { Controller } from './controller'

export interface DebugHandle {
  mode: 'live' | 'fixture'
  /** Fixture only: jump forward to scene time t (seconds) and render that frame now. */
  setTime(t: number): void
  now(): number
  pause(paused: boolean): void
  /** Screen position of an agent's head (CSS px) by agent name. */
  agentAt(name: string): { x: number; y: number } | null
  /** World position and current act of an agent by name. */
  agentPose(name: string): { x: number; y: number; act: string; walking: boolean } | null
  /** Operator frames sent by the fixture transport. */
  sent(): unknown[]
  frameMs(): number
  ready(): boolean
  /** Floor plan summary (pods, rooms, size) for layout tests. */
  layout(): { pods: string[]; rooms: number; W: number; D: number; meetingsInRooms: number }
}

declare global {
  interface Window {
    __officemates?: DebugHandle
  }
}

export function installDebugHooks(ctl: Controller): void {
  const idOf = (name: string) => [...ctl.store.get().agents.values()].find((a) => a.name === name)?.agentId
  window.__officemates = {
    mode: ctl.transport.mode,
    setTime(t) {
      const clock = ctl.clock
      if (!(clock instanceof SimClock)) return
      if (t < clock.now()) throw new Error('the fixture clock only moves forward; reload with ?t= to go back')
      clock.set(t)
      ctl.renderer?.renderAt(t)
    },
    now: () => ctl.clock.now(),
    pause(paused) {
      ctl.clock.paused = paused
    },
    agentAt(name) {
      const id = idOf(name)
      return id ? (ctl.renderer?.agentScreen(id) ?? null) : null
    },
    agentPose(name) {
      const id = idOf(name)
      const c = id ? ctl.renderer?.frame?.byId.get(id) : undefined
      return c ? { x: c.pose.x, y: c.pose.y, act: c.act, walking: c.pose.walking } : null
    },
    sent: () => (ctl.feed ? [...ctl.feed.sent] : []),
    frameMs: () => ctl.renderer?.frameMs ?? 0,
    ready: () => ctl.store.get().ready && !!ctl.renderer,
    layout: () => {
      const L = ctl.scene.layout
      return {
        pods: L.pods.map((p) => p.name),
        rooms: L.rooms.length,
        W: L.W,
        D: L.D,
        meetingsInRooms: ctl.scene.director.roomOf.size,
      }
    },
  }
}
