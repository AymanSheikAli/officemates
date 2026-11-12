// Per-frame view of the office handed to the drawing code. Pure types.

import type { AgentInfo, Approval, Meeting } from '../../../src/shared/protocol'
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

export interface Chip {
  kind: string
  label: string
}

export interface ChipState {
  cur: Chip
  prev: Chip | null
  /** Seconds since the chip changed. */
  u: number
}

export interface Bubble {
  key: string
  text: string
  t0: number
  t1: number
  kind: 'chat' | 'ask' | 'answer' | 'artifact' | 'operator' | 'system'
  artifact?: { name: string; version: number }
  artT?: number
}

export type CardStatus = 'pending' | 'waiting' | 'allowed' | 'denied' | 'expired' | 'cancelled'

export interface CardState {
  /** Stable per approval (or per waiting spell) so the DOM card is reused. */
  key: string
  status: CardStatus
  approval: Approval | null
  /** First non-empty line (labels, accessible names). */
  command: string
  /** The whole command or request, newlines kept: the card shows all of it before Allow can be used. */
  detail: string
  tool: string
  summary: string
  blocking: boolean
  /** Nothing to decide here (waiting for input, a prompt in the agent's own terminal): drawn quieter. */
  quiet: boolean
  /** Scene time the card appeared. */
  t0: number
  /** Scene time it was settled (green / red), if it was. */
  settledAt: number | null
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
  bubble: Bubble | null
  thinking: boolean
  chip: ChipState | null
  card: CardState | null
  /**
   * Pulsing floor rings: amber while an approval waits for the operator, a quiet slate ring while the agent
   * waits on its own terminal, green or red right after a decision.
   */
  ring: { kind: 'pending' | 'wait' | 'ok' | 'deny'; u: number } | null
  sleepy: boolean
  note: string | null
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
  /** Seconds since an artifact was shared in this room (-1 none). */
  artU: number
  artifact: { name: string; version: number } | null
  /** Operator or system line said in the room. */
  bubble: Bubble | null
  /** Recent lines for the wall screen, newest last. */
  lines: { who: string; text: string; color: string }[]
}

/** A live meeting that has no room: its members stay at their desks, linked by a badge. */
export interface HuddleFrame {
  meetingId: string
  topic: string
  status: Meeting['status']
  /** Visible members (agent ids). */
  members: string[]
}

export interface EnvelopeFrame {
  key: string
  from: string | 'operator'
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
  huddles: HuddleFrame[]
  envelopes: EnvelopeFrame[]
  /** 0 closed .. 1 open */
  door: number
  paused: boolean
}
