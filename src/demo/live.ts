import { detectLoop, nameTokens } from '../hub/brakes'
import { isOfficematesError } from '../shared/errors'
import { newApprovalId } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'
import {
  type Activity,
  type AgentStatus,
  type ApprovalField,
  type ArtifactRef,
  type Envelope,
  type MessageType,
  TEAM_ROOM_ID,
} from '../shared/protocol'
import { type AgentName, AMBIENT } from './cast'
import type { Rng } from './rng'
import type { DecisionFrame, DeliverFrame, SendResult, SimAgent, SimMachine } from './sim'
import {
  type ApprovalDraft,
  type ArtifactDraft,
  type Decision,
  MeetingClosed,
  type MeetingPlan,
  type MeetingScope,
  type Msg,
  type Stage,
} from './stage'
import { type Here, type OfficeView, TeamChat } from './team-chat'
import { isAborted, sleep } from './time'
import type { World } from './world'

/** Real-time length of the operator's window before the demo approves on its own (SPEC 10). */
export const AUTO_APPROVE_MS = 8_000

/** The operator's window at a given speed. Fast mode keeps 2 s so a UI test can still click Approve. */
export function approvalWindowMs(scale: number): number {
  return Math.min(AUTO_APPROVE_MS, Math.max(2_000, AUTO_APPROVE_MS * scale))
}
/** Never schedule anything shorter than this, even in fast mode, so frames keep their order on screen. */
const MIN_DELAY_MS = 15
/** The hub's loop brake reads this many agent messages per room. */
const LOOP_HISTORY = 30
const APPROVAL_TTL_MS = 5 * 60_000

export interface LiveStageOptions {
  agents: readonly SimAgent[]
  machines: readonly SimMachine[]
  world: World
  rng: Rng
  /** 1 = real time; fast mode compresses every duration. */
  scale: number
  signal: AbortSignal
  log: Logger
  /** Settles a still-pending approval as allowed, the way an operator click would. False if already decided. */
  autoApprove(approvalId: string, summary: string): boolean
}

interface LiveMeeting {
  id: string
  topic: string
  host: AgentName
  members: AgentName[]
  ended: boolean
  lastOperatorReply: number
  /** The last file somebody shared in it. */
  file?: ArtifactRef
}

const OPERATOR_REPLIES: readonly ((snippet: string, who: AgentName) => string)[] = [
  (s) => `Noted: "${s}". It goes into the summary as an open item.`,
  (s, who) => `Taking that on board: "${s}".\n[TODO] ${who}: follow up on it before this ships.`,
  (s) => `Understood ("${s}"). We'll factor it in before anything is merged.`,
  (s, who) => `Good point on "${s}". ${who} owns it; I'll report back in this meeting.`,
]

function snippet(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 3).trimEnd()}...`
}

/** The command, and below it what the agent says about it: the two fields of a real request. */
function approvalFields(detail: string): ApprovalField[] {
  const [command = '', ...rest] = detail.split('\n\n')
  const field = (name: string, value: string): ApprovalField => ({
    name,
    value,
    length: value.length,
    truncated: false,
    redacted: false,
  })
  return [field('command', command), ...(rest.length > 0 ? [field('description', rest.join('\n\n'))] : [])]
}

/**
 * Runs scenario scripts against the simulated machines. Every action is a real frame to the hub; this class
 * only decides when to send what.
 */
export class LiveStage implements Stage, OfficeView {
  readonly world: World
  readonly team: TeamChat
  private readonly agents = new Map<AgentName, SimAgent>()
  private readonly ids = new Map<string, SimAgent>()
  private readonly machines: readonly SimMachine[]
  private readonly rng: Rng
  private readonly scale: number
  private readonly signal: AbortSignal
  private readonly log: Logger
  private readonly autoApprove: LiveStageOptions['autoApprove']
  private readonly claimed = new Set<AgentName>()
  private readonly meetings = new Map<string, LiveMeeting>()
  /** Agent messages per room as the hub's loop brake will see them (DM pairs keyed by agent ids). */
  private readonly history = new Map<string, { senderId: string; text: string }[]>()
  private readonly operatorSeen = new Set<string>()
  private names: Set<string> | undefined

  constructor(opts: LiveStageOptions) {
    this.world = opts.world
    this.machines = opts.machines
    this.rng = opts.rng
    this.scale = opts.scale
    this.signal = opts.signal
    this.log = opts.log
    this.autoApprove = opts.autoApprove
    this.team = new TeamChat(this, opts.rng.fork('team'), opts.log)
    for (const a of opts.agents) {
      this.agents.set(a.spec.name, a)
      this.ids.set(a.agentId, a)
    }
    for (const m of this.machines) {
      m.on('meeting', (meeting) => {
        const live = this.meetings.get(meeting.meetingId)
        if (live && meeting.status === 'ended') live.ended = true
      })
      m.on('deliver', (frame) => this.onDeliver(frame))
    }
  }

  // ---------- timing ----------

  private ms(minMs: number, maxMs: number): number {
    return Math.max(MIN_DELAY_MS, Math.round(this.rng.between(minMs, maxMs) * this.scale))
  }

  wait(minMs: number, maxMs: number): Promise<void> {
    return sleep(this.ms(minMs, maxMs), this.signal)
  }

  /** Time to "type" a message: longer texts take longer, within limits. */
  private typingMs(text: string): number {
    const base = Math.min(4_500, Math.max(1_200, 700 + text.length * 12))
    return this.ms(base * 0.8, base * 1.2)
  }

  get paused(): boolean {
    return this.machines.some((m) => m.paused)
  }

  /** Holds every hub-visible action while the operator has paused the office. */
  async gate(): Promise<void> {
    while (this.paused) await sleep(200, this.signal)
  }

  // ---------- agents and statuses ----------

  agent(name: AgentName): SimAgent {
    const a = this.agents.get(name)
    if (!a) throw new Error(`no demo agent ${name}`)
    return a
  }

  byId(agentId: string): SimAgent | undefined {
    return this.ids.get(agentId)
  }

  meetingOf(name: AgentName): Here['meeting'] {
    for (const m of this.meetings.values())
      if (!m.ended && m.members.includes(name))
        return { topic: m.topic, others: m.members.filter((other) => other !== name) }
    return undefined
  }

  isClaimed(name: AgentName): boolean {
    return this.claimed.has(name)
  }

  /** Hands every agent back to ambient work (end of a scenario). */
  releaseAll(): void {
    this.claimed.clear()
  }

  setStatus(name: AgentName, state: AgentStatus['state'], activity?: Activity, note?: string): void {
    const clipped = activity
      ? { kind: activity.kind, label: activity.label.slice(0, LIMITS.ACTIVITY_LABEL_MAX) }
      : undefined
    this.agent(name).setStatus(state, clipped, note)
  }

  act(name: AgentName, activity: Activity, note?: string): void {
    this.claimed.add(name)
    this.setStatus(name, 'working', activity, note)
  }

  async work(
    name: AgentName,
    activity: Activity,
    minMs: number,
    maxMs: number,
    note?: string,
  ): Promise<void> {
    this.act(name, activity, note)
    await this.wait(minMs, maxMs)
    this.usage(name)
  }

  idle(name: AgentName, note?: string): void {
    this.claimed.add(name)
    this.setStatus(name, 'idle', undefined, note)
  }

  /** Token usage for the stats counter, in the range a real coding turn produces. */
  usage(name: AgentName): void {
    this.agent(name).usage({
      input: this.rng.int(600, 5_000),
      output: this.rng.int(120, 1_400),
      cacheRead: this.rng.int(3_000, 36_000),
      cacheWrite: this.rng.int(0, 2_500),
    })
  }

  private async typing(name: AgentName, label: string, text: string): Promise<void> {
    this.act(name, { kind: 'message', label })
    await sleep(this.typingMs(text), this.signal)
  }

  /** Background life: agents no scenario needs drift between their usual tasks and short idle spells. */
  async ambient(name: AgentName): Promise<void> {
    const pool = AMBIENT[name]
    for (;;) {
      await this.wait(2_500, 7_000)
      if (this.claimed.has(name) || this.paused) continue
      if (this.rng.chance(0.2)) {
        this.setStatus(name, 'idle')
        await this.wait(6_000, 16_000)
        continue
      }
      this.setStatus(name, 'working', this.rng.pick(pool))
      if (this.rng.chance(0.6)) this.usage(name)
    }
  }

  // ---------- messages ----------

  private names_(): Set<string> {
    this.names ??= nameTokens([...this.agents.values()].map((a) => a.handle))
    return this.names
  }

  /** True when the hub's loop brake would fire on this message (never expected for scripted lines). */
  private wouldLoop(key: string, senderId: string, text: string): boolean {
    const past = this.history.get(key) ?? []
    return detectLoop([...past.slice(-(LOOP_HISTORY - 1)), { senderId, text }], this.names_())
  }

  private remember(key: string, senderId: string, text: string): void {
    const list = this.history.get(key) ?? []
    list.push({ senderId, text })
    if (list.length > LOOP_HISTORY * 2) list.splice(0, list.length - LOOP_HISTORY)
    this.history.set(key, list)
  }

  private dmKey(a: SimAgent, b: SimAgent): string {
    return `dm:${[a.agentId, b.agentId].sort().join('|')}`
  }

  /** Sends with one retry after a rate-limit answer (fast mode can outrun the per-agent budget). */
  async send(sender: SimAgent, env: Envelope): Promise<SendResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await sender.send(env)
      } catch (e) {
        if (attempt < 2 && isOfficematesError(e) && e.code === 'rate_limited') {
          const wait = Number(e.details?.retryAfterMs ?? 2_000)
          await sleep(Math.min(Math.max(wait, 100) + 50, 30_000), this.signal)
          continue
        }
        throw e
      }
    }
  }

  /** Resolves true once `machine` received the message, false after the timeout. */
  private delivered(machine: SimMachine, id: string): { done: Promise<boolean>; cancel: () => void } {
    let finish: (v: boolean) => void = () => {}
    const done = new Promise<boolean>((resolve) => {
      finish = resolve
    })
    let timer: NodeJS.Timeout | undefined
    const settle = (v: boolean): void => {
      clearTimeout(timer)
      machine.off('deliver', onDeliver)
      this.signal.removeEventListener('abort', onAbort)
      finish(v)
    }
    const onDeliver = (f: DeliverFrame): void => {
      if (f.envelope.id === id) settle(true)
    }
    const onAbort = (): void => settle(false)
    timer = setTimeout(() => settle(false), Math.max(1_500, 8_000 * this.scale))
    machine.on('deliver', onDeliver)
    this.signal.addEventListener('abort', onAbort, { once: true })
    return { done, cancel: () => settle(false) }
  }

  private async direct(
    fromName: AgentName,
    toName: AgentName,
    type: MessageType,
    text: string,
    replyTo?: string,
  ): Promise<Msg | undefined> {
    const from = this.agent(fromName)
    const to = this.agent(toName)
    await this.gate()
    await this.typing(fromName, type === 'answer' ? `answering ${toName}` : `asking ${toName}`, text)
    await this.gate()
    const key = this.dmKey(from, to)
    if (this.wouldLoop(key, from.agentId, text)) {
      this.log.debug('skipped a direct message the loop brake would flag', { from: fromName, to: toName })
      return undefined
    }
    const env = from.envelope({ kind: 'agent', agentId: to.agentId }, type, text, replyTo ? { replyTo } : {})
    const arrival = this.delivered(to.machine, env.id)
    try {
      await this.send(from, env)
    } catch (e) {
      arrival.cancel()
      throw e
    }
    this.remember(key, from.agentId, text)
    this.usage(fromName)
    await arrival.done
    return { id: env.id, from: fromName, type, text }
  }

  ask(from: AgentName, to: AgentName, text: string): Promise<Msg | undefined> {
    return this.direct(from, to, 'ask', text)
  }

  async answer(from: AgentName, ask: Msg | undefined, text: string): Promise<Msg | undefined> {
    if (!ask) return undefined
    return this.direct(from, ask.from, 'answer', text, ask.id)
  }

  // ---------- meetings ----------

  async meeting(plan: MeetingPlan, body: (m: MeetingScope) => Promise<string>): Promise<void> {
    await this.gate()
    const host = this.agent(plan.host)
    await this.typing(plan.host, `starting '${plan.topic}'`, plan.agenda ?? plan.topic)
    await this.gate()
    const meeting = await this.retryRate(() =>
      host.startMeeting(
        plan.topic,
        plan.agenda,
        plan.invite.map((n) => this.agent(n).agentId),
      ),
    )
    const live: LiveMeeting = {
      id: meeting.meetingId,
      topic: plan.topic,
      host: plan.host,
      members: [plan.host, ...plan.invite],
      ended: meeting.status === 'ended',
      lastOperatorReply: 0,
    }
    this.meetings.set(live.id, live)
    for (const name of live.members) this.act(name, { kind: 'message', label: `meeting: ${plan.topic}` })
    await this.wait(1_500, 3_000)

    let summary: string | undefined
    let failure: unknown
    try {
      summary = await body(this.scope(live))
    } catch (e) {
      if (!(e instanceof MeetingClosed)) failure = e
    }
    if (!live.ended && !this.signal.aborted) {
      try {
        await this.gate()
        if (summary) await this.typing(plan.host, `wrapping up '${plan.topic}'`, summary)
        await host.endMeeting(live.id, summary ?? 'Closed early; open items stay with their owners.')
      } catch (e) {
        if (!isAborted(e)) this.log.debug('could not end the meeting', { error: String(e) })
      }
    }
    live.ended = true
    this.meetings.delete(live.id)
    if (failure !== undefined) throw failure
    if (live.file) await this.team.handOver(plan.host, plan.topic, live.file)
    // Everyone leaves with something to do; the scenario's aftermath then says what exactly.
    for (const name of live.members) {
      this.act(name, {
        kind: 'think',
        label: `follow-ups from '${live.topic}'`.slice(0, LIMITS.ACTIVITY_LABEL_MAX),
      })
    }
  }

  private scope(live: LiveMeeting): MeetingScope {
    return {
      topic: live.topic,
      say: (from, text) => this.roomSay(live, from, 'chat', text),
      ask: (from, text) => this.roomSay(live, from, 'ask', text),
      answer: (from, ask, text) => this.roomSay(live, from, 'answer', text, ask.id),
      share: (from, draft) => this.share(live, from, draft),
    }
  }

  private closedError(live: LiveMeeting, e: unknown): unknown {
    // conflict = ended, forbidden = no longer a member: either way this meeting is over for the script.
    if (
      isOfficematesError(e) &&
      (e.code === 'conflict' || e.code === 'forbidden' || e.code === 'not_found')
    ) {
      live.ended = true
      return new MeetingClosed(live.topic)
    }
    return e
  }

  private async roomSay(
    live: LiveMeeting,
    fromName: AgentName,
    type: MessageType,
    text: string,
    replyTo?: string,
  ): Promise<Msg> {
    if (live.ended) throw new MeetingClosed(live.topic)
    await this.gate()
    await this.typing(fromName, `meeting: ${live.topic}`, text)
    await this.gate()
    if (live.ended) throw new MeetingClosed(live.topic)
    const from = this.agent(fromName)
    const key = `room:${live.id}`
    const env = from.envelope({ kind: 'room', roomId: live.id }, type, text, replyTo ? { replyTo } : {})
    if (this.wouldLoop(key, from.agentId, text)) {
      this.log.debug('skipped a meeting line the loop brake would flag', { from: fromName })
      return { id: env.id, from: fromName, type, text }
    }
    try {
      await this.send(from, env)
    } catch (e) {
      throw this.closedError(live, e)
    }
    this.remember(key, from.agentId, text)
    this.usage(fromName)
    return { id: env.id, from: fromName, type, text }
  }

  private async share(live: LiveMeeting, fromName: AgentName, draft: ArtifactDraft): Promise<number> {
    if (live.ended) throw new MeetingClosed(live.topic)
    await this.gate()
    const from = this.agent(fromName)
    this.act(fromName, { kind: 'tool', label: `sharing ${draft.name}` })
    await this.wait(1_500, 3_000)
    await this.gate()
    if (live.ended) throw new MeetingClosed(live.topic)
    let meta: Awaited<ReturnType<SimAgent['putArtifact']>>
    try {
      meta = await this.retryRate(() =>
        from.putArtifact({
          name: draft.name,
          mime: draft.mime,
          content: draft.content,
          roomId: live.id,
          ...(draft.note ? { note: draft.note } : {}),
        }),
      )
    } catch (e) {
      throw this.closedError(live, e)
    }
    this.world.recordVersion(draft.name, meta.version)
    const text = draft.text.replaceAll('{v}', String(meta.version))
    const { name, version, mime, size, sha256 } = meta
    live.file = { name, version, mime, size, sha256 }
    const env = from.envelope({ kind: 'room', roomId: live.id }, 'artifact', text, { artifact: live.file })
    try {
      await this.send(from, env)
    } catch (e) {
      throw this.closedError(live, e)
    }
    this.remember(`room:${live.id}`, from.agentId, text)
    this.usage(fromName)
    return meta.version
  }

  /** An artifact outside any meeting (the contract the office starts with). */
  async publish(fromName: AgentName, draft: Omit<ArtifactDraft, 'text'>): Promise<number> {
    const meta = await this.retryRate(() =>
      this.agent(fromName).putArtifact({
        name: draft.name,
        mime: draft.mime,
        content: draft.content,
        ...(draft.note ? { note: draft.note } : {}),
      }),
    )
    this.world.recordVersion(draft.name, meta.version)
    return meta.version
  }

  private async retryRate<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn()
      } catch (e) {
        if (attempt < 2 && isOfficematesError(e) && e.code === 'rate_limited') {
          const wait = Number(e.details?.retryAfterMs ?? 2_000)
          await sleep(Math.min(Math.max(wait, 100) + 50, 30_000), this.signal)
          continue
        }
        throw e
      }
    }
  }

  // ---------- approvals ----------

  async approval(name: AgentName, draft: ApprovalDraft): Promise<Decision> {
    await this.gate()
    const agent = this.agent(name)
    this.claimed.add(name)
    const label = { kind: 'bash' as const, label: draft.label }
    this.setStatus(name, 'waiting', label, 'waiting for an OK')
    const approvalId = newApprovalId()
    const local = new AbortController()
    const onAbort = () => local.abort()
    this.signal.addEventListener('abort', onAbort, { once: true })
    let onDecision: ((f: DecisionFrame) => void) | undefined
    const decided = new Promise<Decision>((resolve) => {
      onDecision = (f) => {
        if (f.approvalId === approvalId) resolve(f.decision)
      }
      agent.machine.on('decision', onDecision)
    })
    try {
      await agent.requestApproval(
        {
          approvalId,
          tool: draft.tool,
          summary: draft.summary.slice(0, 200),
          detail: draft.detail.slice(0, 4_000),
          fields: approvalFields(draft.detail),
          complete: true,
          reasons: draft.reasons.slice(0, 10).map((r) => r.slice(0, 200)),
          ...(draft.triggeredBy?.id ? { triggeredBy: draft.triggeredBy.id } : {}),
        },
        APPROVAL_TTL_MS,
      )
      const autopilot = (async (): Promise<'auto'> => {
        await sleep(approvalWindowMs(this.scale), local.signal)
        // A paused office is the operator's way of saying "not now": the timer waits too.
        while (this.paused) await sleep(200, local.signal)
        return 'auto'
      })()
      autopilot.catch(() => {})
      const first = await Promise.race([decided, autopilot])
      let decision: Decision
      if (first === 'auto') {
        this.autoApprove(approvalId, draft.summary)
        // The hub answers the auto-approval with a decision frame; the fallback only covers a lost frame.
        decision = await Promise.race([decided, sleep(3_000, local.signal).then((): Decision => 'allow')])
      } else {
        decision = first
      }
      this.setStatus(
        name,
        'working',
        decision === 'allow' ? label : { kind: 'think', label: 'approval declined, re-planning' },
      )
      this.usage(name)
      return decision
    } finally {
      local.abort()
      this.signal.removeEventListener('abort', onAbort)
      if (onDecision) agent.machine.off('decision', onDecision)
    }
  }

  // ---------- the operator ----------

  private onDeliver(frame: DeliverFrame): void {
    const env = frame.envelope
    if (env.from.kind !== 'operator' || env.to.kind !== 'room') return
    if (env.to.roomId === TEAM_ROOM_ID) {
      this.team.deliver(frame)
      return
    }
    if (this.operatorSeen.has(env.id)) return
    this.operatorSeen.add(env.id)
    const live = this.meetings.get(env.to.roomId)
    if (!live || live.ended) return
    this.replyToOperator(live, env.text).catch((e) => {
      if (!isAborted(e) && !(e instanceof MeetingClosed))
        this.log.debug('operator reply failed', { error: String(e) })
    })
  }

  private async replyToOperator(live: LiveMeeting, text: string): Promise<void> {
    const now = Date.now()
    if (now - live.lastOperatorReply < Math.max(2_000, 8_000 * this.scale)) return
    live.lastOperatorReply = now
    const responder = live.host
    const reply = this.rng.pick(OPERATOR_REPLIES)(snippet(text, 60), responder)
    await this.wait(1_000, 2_200)
    if (live.ended) return
    await this.roomSay(live, responder, 'chat', reply)
  }
}
