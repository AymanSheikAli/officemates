import { AGENTS, type AgentName } from '../../src/demo/cast'
import type { Rng } from '../../src/demo/rng'
import type {
  ApprovalDraft,
  ArtifactDraft,
  Decision,
  MeetingPlan,
  MeetingScope,
  Msg,
  Stage,
} from '../../src/demo/stage'
import { World } from '../../src/demo/world'
import { detectLoop, lowContentFlags, nameTokens } from '../../src/hub/brakes'
import type { Activity, MessageType } from '../../src/shared/protocol'

export interface Recorded {
  room: string
  from: AgentName
  type: MessageType
  text: string
  id: string
  replyTo?: string
}

export interface RecordedMeeting {
  room: string
  plan: MeetingPlan
  summary?: string
}

/**
 * Replays scenario scripts without a hub, instantly. Rooms work like the hub's: one per agent pair for
 * direct messages (shared by every scenario, like the real DM rooms), a new one per meeting. After every
 * message it runs the hub's own loop detector on that room's last 30 agent messages.
 */
export class RecordingStage implements Stage {
  readonly world: World
  readonly messages: Recorded[] = []
  readonly meetings: RecordedMeeting[] = []
  readonly artifacts: (ArtifactDraft & { version: number; room: string })[] = []
  readonly approvals: { agent: AgentName; draft: ApprovalDraft; decision: Decision; at: number }[] = []
  readonly activities: { agent: AgentName; activity?: Activity; note?: string }[] = []
  /** Rooms where the hub would have paused a loop, with the message that tripped it. */
  readonly loops: string[] = []
  /** Single messages the brake would count as low content (a stricter bar than a loop). */
  readonly lowContent: string[] = []
  /** Answers to approvals; alternate to cover both branches. */
  decide: (draft: ApprovalDraft) => Decision = () => 'allow'
  private readonly history = new Map<string, { senderId: string; text: string }[]>()
  private readonly asks = new Map<string, { to?: AgentName; room: string }>()
  private readonly names = nameTokens(AGENTS.map((a) => `${a.name}@${a.machine}`))
  private seq = 0
  private meetingSeq = 0

  constructor(rng: Rng) {
    this.world = new World(rng)
  }

  private record(room: string, from: AgentName, type: MessageType, text: string, replyTo?: string): Msg {
    const id = `m${++this.seq}`
    this.messages.push({ room, from, type, text, id, ...(replyTo ? { replyTo } : {}) })
    const list = this.history.get(room) ?? []
    list.push({ senderId: from, text })
    this.history.set(room, list)
    const window = list.slice(-30)
    if (detectLoop(window, this.names)) this.loops.push(`${room}: ${from}: ${text}`)
    if (lowContentFlags(window, this.names).at(-1)) this.lowContent.push(`${room}: ${from}: ${text}`)
    return { id, from, type, text }
  }

  private dmRoom(a: AgentName, b: AgentName): string {
    return `dm:${[a, b].sort().join('|')}`
  }

  async wait(): Promise<void> {}

  act(agent: AgentName, activity: Activity, note?: string): void {
    this.activities.push({ agent, activity, ...(note ? { note } : {}) })
  }

  async work(agent: AgentName, activity: Activity, _min: number, _max: number, note?: string): Promise<void> {
    this.act(agent, activity, note)
  }

  idle(agent: AgentName, note?: string): void {
    this.activities.push({ agent, ...(note ? { note } : {}) })
  }

  async ask(from: AgentName, to: AgentName, text: string): Promise<Msg | undefined> {
    if (from === to) throw new Error('cannot ask yourself')
    const room = this.dmRoom(from, to)
    const msg = this.record(room, from, 'ask', text)
    this.asks.set(msg.id, { to, room })
    return msg
  }

  async answer(from: AgentName, ask: Msg | undefined, text: string): Promise<Msg | undefined> {
    if (!ask) return undefined
    const original = this.asks.get(ask.id)
    // Same rule as the hub: answer only what was addressed to you.
    if (original?.to !== from) throw new Error(`${from} answers an ask that was not addressed to it`)
    return this.record(this.dmRoom(from, ask.from), from, 'answer', text, ask.id)
  }

  async meeting(plan: MeetingPlan, body: (m: MeetingScope) => Promise<string>): Promise<void> {
    const room = `meeting:${++this.meetingSeq}`
    const members = new Set<AgentName>([plan.host, ...plan.invite])
    const member = (who: AgentName) => {
      if (!members.has(who)) throw new Error(`${who} speaks in '${plan.topic}' without being invited`)
    }
    const scope: MeetingScope = {
      topic: plan.topic,
      say: async (from, text) => {
        member(from)
        return this.record(room, from, 'chat', text)
      },
      ask: async (from, text) => {
        member(from)
        const msg = this.record(room, from, 'ask', text)
        this.asks.set(msg.id, { room })
        return msg
      },
      answer: async (from, ask, text) => {
        member(from)
        if (this.asks.get(ask.id)?.room !== room) throw new Error('answer to an ask from another room')
        return this.record(room, from, 'answer', text, ask.id)
      },
      share: async (from, draft) => {
        member(from)
        const version = this.world.nextVersion(draft.name)
        this.world.recordVersion(draft.name, version)
        this.artifacts.push({ ...draft, version, room })
        this.record(room, from, 'artifact', draft.text.replaceAll('{v}', String(version)))
        return version
      },
    }
    const entry: RecordedMeeting = { room, plan }
    this.meetings.push(entry)
    entry.summary = await body(scope)
  }

  async approval(agent: AgentName, draft: ApprovalDraft): Promise<Decision> {
    const decision = this.decide(draft)
    this.approvals.push({ agent, draft, decision, at: this.messages.length })
    return decision
  }
}
