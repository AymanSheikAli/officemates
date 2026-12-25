// Per-frame view of the office handed to the drawing code. Pure types.

import type { AgentInfo, Meeting } from '../../../src/shared/protocol'
import type { Look } from './appearance'
import type { Pose } from './motion'

export type Act =
  | 'walk'
  | 'hop'
  | 'stand'
  | 'type'
  | 'read'
  | 'think'
  | 'idle'
  | 'sleep'
  | 'wake'
  | 'raise'
  | 'approved'
  | 'listen'
  | 'talk'

/** Somebody just said something. The office shows that it happened; the chat has the words. */
export interface Speech {
  kind: 'chat' | 'ask' | 'answer'
  t0: number
  t1: number
}

export interface Rig {
  ox: number
  oy: number
  S: number
  front: number
  side: number
  fx: number
  fy: number
  cx: number
  bodyBottom: number
  bodyTop: number
  hx: number
  hy: number
  R: number
  tilt: number
  shL: [number, number]
  shR: [number, number]
  hL: [number, number]
  hR: [number, number]
  sit: number
  walk: number
  g: number
  /** Walking rise and fall of the body (rig px); labels subtract it so they glide instead of bouncing. */
  bob: number
  /** Feet (x, y, lift) in rig px around the root, left then right; planted feet stay still on the floor. */
  feet: [[number, number, number], [number, number, number]]
  sleep: boolean
  headTop: number
  splitHands: boolean
  glance: number
}

export interface CharFrame {
  id: string
  agent: AgentInfo
  look: Look
  pose: Pose
  act: Act
  /** Seconds since the act started (for one-shot animations). */
  actU: number
  atDesk: boolean
  inMeeting: boolean
  speech: Speech | null
  thinking: boolean
  /** Waits for the person to decide something, or for an answer on its own computer. */
  needs: 'approval' | 'input' | null
  /**
   * Pulsing floor rings: amber while an approval waits for the operator, a quiet slate ring while the agent
   * waits on its own terminal, green or red right after a decision.
   */
  ring: { kind: 'pending' | 'wait' | 'ok' | 'deny'; u: number } | null
  sleepy: boolean
  selected: boolean
  hovered: boolean
  /** True while the character is inside the doorway and must be clipped to it. */
  inDoorway: boolean
  /** Where the eyes glance on screen, -1 (left) .. 1 (right): listeners follow whoever speaks. */
  glance: number
  /** Desk seat owner key of this agent. */
  deskOwner: string
  rig: Rig | null
}

export type MonitorState = 'off' | 'away' | 'work' | 'on' | 'sleep' | 'alert' | 'ok'

export interface RoomFrame {
  index: number
  meeting: Meeting | null
  /** 0..1: screen and lights switch on with the meeting and off after it. */
  power: number
  /** Badge opacity (fades out a little after the meeting ends). */
  badge: number
  members: number
  /** Seconds since a file was shared in this room (-1 none). */
  artU: number
}

export interface EnvelopeFrame {
  key: string
  /** An agent id, or the person at the chat. */
  from: string
  to: string
  kind: 'ask' | 'answer' | 'chat'
  /** 0..1 along the flight, 1 on arrival. */
  u: number
  /** Seconds since arrival, -1 while flying. */
  after: number
}

export interface Frame {
  t: number
  wall: number
  chars: CharFrame[]
  byId: Map<string, CharFrame>
  monitors: Map<string, { state: MonitorState; color: string; idx: number }>
  rooms: RoomFrame[]
  envelopes: EnvelopeFrame[]
  /** 0 closed .. 1 open */
  door: number
  paused: boolean
}
