import type { Activity, MessageType } from '../shared/protocol'
import type { AgentName } from './cast'
import type { Rng } from './rng'
import type { World } from './world'

/**
 * What scenario scripts are written against. The live implementation drives simulated devices through the
 * real hub; tests replay the same scripts against a recorder to check them without a network.
 */

export interface Msg {
  readonly id: string
  readonly from: AgentName
  readonly type: MessageType
  readonly text: string
}

export interface ArtifactDraft {
  name: string
  mime: string
  content: string
  note?: string
  /** Text of the message that announces the upload in the meeting; `{v}` becomes the stored version. */
  text: string
}

export interface ApprovalDraft {
  tool: string
  summary: string
  detail: string
  reasons: string[]
  /** Activity label shown while the agent waits (the command it wants to run). */
  label: string
  triggeredBy?: Msg | undefined
}

export type Decision = 'allow' | 'deny'

export interface MeetingPlan {
  host: AgentName
  topic: string
  agenda?: string
  invite: AgentName[]
}

export interface MeetingScope {
  readonly topic: string
  say(from: AgentName, text: string): Promise<Msg>
  /** A question to the room (type `ask`). */
  ask(from: AgentName, text: string): Promise<Msg>
  answer(from: AgentName, ask: Msg, text: string): Promise<Msg>
  /** Uploads an artifact into the meeting and announces it. Resolves with the stored version. */
  share(from: AgentName, draft: ArtifactDraft): Promise<number>
}

export interface Stage {
  readonly world: World
  /** Lets the story breathe (scaled in fast mode). */
  wait(minMs: number, maxMs: number): Promise<void>
  /** Shows the agent working on `activity` and returns at once. */
  act(agent: AgentName, activity: Activity, note?: string): void
  /** `act`, then wait. */
  work(agent: AgentName, activity: Activity, minMs: number, maxMs: number, note?: string): Promise<void>
  idle(agent: AgentName, note?: string): void
  /** Direct question to a colleague. Undefined when the exchange was skipped. */
  ask(from: AgentName, to: AgentName, text: string): Promise<Msg | undefined>
  answer(from: AgentName, ask: Msg | undefined, text: string): Promise<Msg | undefined>
  /**
   * Starts a meeting, runs `body`, then ends the meeting with the summary `body` returns. If the operator
   * ends the meeting early, the rest of `body` is skipped and the story moves on.
   */
  meeting(plan: MeetingPlan, body: (m: MeetingScope) => Promise<string>): Promise<void>
  /** Asks the operator. Auto-approved after a few seconds when nobody decides. */
  approval(agent: AgentName, draft: ApprovalDraft): Promise<Decision>
}

/** Thrown by meeting actions once the meeting is over (ended by the operator or a brake). */
export class MeetingClosed extends Error {
  constructor(topic: string) {
    super(`meeting '${topic}' is over`)
    this.name = 'MeetingClosed'
  }
}

export type ScenarioId = 'contract' | 'ci' | 'migration' | 'component'

export interface ScenarioContext {
  stage: Stage
  /** Fresh stream for this run: numbers, durations, who joins. */
  rng: Rng
  /** How many times this scenario ran before (from a seeded offset); picks variant and phrasing. */
  round: number
}

export interface Scenario {
  readonly id: ScenarioId
  readonly title: string
  /** Distinct topics; rounds rotate through them. */
  readonly variants: number
  run(ctx: ScenarioContext): Promise<void>
}

/** Phrasings each direct message has at least (and the span of the seeded starting rounds). */
export const PHRASINGS = 3

/**
 * Which topic a round tells (`variant`) and how many times that topic was told before (`cycle`, which picks
 * the wording). The hub's loop brake compares a sender's text with its last 4 messages in the same room, so
 * a direct-message room used by a single topic needs at least 5 wordings per line; rooms shared by two or
 * more topics are fine with 3.
 */
export function rotation(round: number, variants: number): { variant: number; cycle: number } {
  const r = Math.max(0, Math.floor(round))
  return { variant: r % variants, cycle: Math.floor(r / variants) }
}

/** The wording for this cycle. */
export function phrase<T>(options: readonly [T, ...T[]], cycle: number): T {
  return options[Math.max(0, Math.floor(cycle)) % options.length] as T
}
