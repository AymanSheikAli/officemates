import type { AgentInfo, Meeting } from '../shared/protocol'

// Resolves the `to` of a tool call: an agent id, name@machine, a bare name (unique among online
// colleagues), a meeting id, or a meeting topic (unique among active meetings the caller is in). Callers ask
// isOperatorName first where the operator can be meant.

export type ResolvedTarget = { kind: 'agent'; agent: AgentInfo } | { kind: 'room'; meeting: Meeting }

export interface TargetContext {
  selfId: string
  agents: readonly AgentInfo[]
  meetings: readonly Meeting[]
}

export type TargetResult = ResolvedTarget | { error: string }

export function isActiveMember(meeting: Meeting, agentId: string): boolean {
  return meeting.members.some((m) => m.kind === 'agent' && m.id === agentId && m.leftAt === undefined)
}

function onlineList(ctx: TargetContext): string {
  const online = ctx.agents.filter((a) => a.online && a.agentId !== ctx.selfId).map((a) => a.handle)
  return online.length > 0
    ? `Online colleagues: ${online.slice(0, 12).join(', ')}.`
    : 'No colleagues are online.'
}

/**
 * An open meeting of the caller's whose topic is also a name for the operator ("Team"). New meetings cannot take
 * one, but an older hub or an older member may have. "operator" itself always means the person.
 */
export function meetingNamedLikeOperator(raw: string, ctx: TargetContext): Meeting | undefined {
  const name = raw.trim().replace(/^@/, '').toLowerCase()
  if (name === 'operator') return undefined
  return ctx.meetings.find(
    (m) => m.status !== 'ended' && isActiveMember(m, ctx.selfId) && m.topic.trim().toLowerCase() === name,
  )
}

export function resolveTarget(raw: string, ctx: TargetContext): TargetResult {
  const input = raw.trim().replace(/^@/, '')
  if (!input)
    return { error: 'Say who to send to: a colleague (name or name@machine), a meeting or the operator.' }
  const lower = input.toLowerCase()
  if (/^a_[0-9a-z]{16}$/.test(input)) {
    const agent = ctx.agents.find((a) => a.agentId === input)
    if (!agent) return { error: `No colleague with id ${input}. ${onlineList(ctx)}` }
    if (agent.agentId === ctx.selfId) return { error: 'That is you.' }
    return { kind: 'agent', agent }
  }
  if (/^r_[0-9a-z]{26}$/.test(input)) {
    const meeting = ctx.meetings.find((m) => m.meetingId === input)
    if (!meeting) return { error: `No meeting with id ${input}.` }
    if (meeting.status === 'ended') return { error: `Meeting '${meeting.topic}' has ended.` }
    return { kind: 'room', meeting }
  }
  if (input.includes('@')) {
    const matches = ctx.agents.filter((a) => a.handle.toLowerCase() === lower)
    const agent = matches.find((a) => a.online) ?? matches[0]
    if (!agent) return { error: `No colleague called ${input}. ${onlineList(ctx)}` }
    if (agent.agentId === ctx.selfId) return { error: 'That is you.' }
    return { kind: 'agent', agent }
  }
  const others = ctx.agents.filter((a) => a.agentId !== ctx.selfId && a.name.toLowerCase() === lower)
  const online = others.filter((a) => a.online)
  if (online.length === 1 && online[0]) return { kind: 'agent', agent: online[0] }
  if (online.length > 1) {
    return {
      error: `Several colleagues are called ${input}: ${online.map((a) => a.handle).join(', ')}. Use name@machine.`,
    }
  }
  const mine = ctx.meetings.filter((m) => m.status !== 'ended' && isActiveMember(m, ctx.selfId))
  const byTopic = mine.filter((m) => m.topic.toLowerCase() === lower)
  if (byTopic.length === 1 && byTopic[0]) return { kind: 'room', meeting: byTopic[0] }
  if (byTopic.length > 1) {
    return {
      error: `Several of your meetings are called '${input}': ${byTopic.map((m) => m.meetingId).join(', ')}. Use the meeting id.`,
    }
  }
  if (others.length === 1 && others[0]) return { kind: 'agent', agent: others[0] }
  if (others.length > 1) {
    return {
      error: `Several offline colleagues are called ${input}: ${others.map((a) => a.handle).join(', ')}. Use name@machine.`,
    }
  }
  if (lower === ctx.agents.find((a) => a.agentId === ctx.selfId)?.name.toLowerCase()) {
    return { error: 'That is you.' }
  }
  return { error: `No colleague or meeting called ${input}. ${onlineList(ctx)}` }
}

/** Meeting lookup for meeting actions: id, or topic among the caller's (then all active) meetings. */
export function resolveMeeting(
  raw: string,
  ctx: TargetContext,
  opts: { includeNotJoined: boolean },
): { meeting: Meeting } | { error: string } {
  const input = raw.trim()
  if (!input) return { error: 'Say which meeting (its id or topic).' }
  if (/^r_[0-9a-z]{26}$/.test(input)) {
    const meeting = ctx.meetings.find((m) => m.meetingId === input)
    return meeting ? { meeting } : { error: `No meeting with id ${input}.` }
  }
  const lower = input.toLowerCase()
  const open = ctx.meetings.filter((m) => m.status !== 'ended' && m.topic.toLowerCase() === lower)
  const mine = open.filter((m) => isActiveMember(m, ctx.selfId))
  const pool = mine.length > 0 || !opts.includeNotJoined ? mine : open
  if (pool.length === 1 && pool[0]) return { meeting: pool[0] }
  if (pool.length > 1) {
    return {
      error: `Several meetings are called '${input}': ${pool.map((m) => m.meetingId).join(', ')}. Use the id.`,
    }
  }
  return { error: `No active meeting called '${input}'.` }
}
