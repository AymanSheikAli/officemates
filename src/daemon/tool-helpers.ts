import type { ToolResult } from '../shared/ipc'
import type { Meeting } from '../shared/protocol'
import type { DaemonCore } from './core'
import type { ScrubResult } from './policy/scrub'
import type { LocalAgent } from './registry'
import type { TargetContext } from './targets'

// What every tool needs: short results, the note about redacted secrets, and meeting topics quoted in a way
// that keeps the gate honest.

export const text = (t: string): ToolResult => ({ text: t })
export const fail = (t: string): ToolResult => ({ text: t, isError: true })

/** Ends a tool call with exactly this text as its error. */
export class Refusal extends Error {}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

export function redactionNote(r: ScrubResult | undefined, what = 'text'): string {
  if (!r || r.count === 0) return ''
  return ` Officemates redacted ${plural(r.count, 'secret')} (${r.kinds.join(', ')}) from your ${what} before it left this machine.`
}

export function targetContext(core: DaemonCore, agent: LocalAgent): TargetContext {
  return {
    selfId: agent.agentId,
    agents: [...core.mirror.agents.values()],
    meetings: [...core.mirror.meetings.values()],
  }
}

/** Someone other than this agent (or an operator trusted as the user) wrote the meeting's topic. */
export function foreignTopic(core: DaemonCore, agent: LocalAgent, m: Meeting): boolean {
  const by = m.createdBy
  if (by.kind === 'agent') return by.agentId !== agent.agentId
  if (by.kind === 'operator') return core.operatorTrust() !== 'user'
  return false
}

/**
 * A meeting topic going into a tool result. Topics are written by whoever started the meeting: one written
 * by someone else can steer the turn like a message can, so the turn becomes colleague-influenced.
 */
export function topicOf(core: DaemonCore, agent: LocalAgent, m: Meeting): string {
  if (foreignTopic(core, agent, m)) {
    const by =
      m.createdBy.kind === 'agent'
        ? (core.mirror.handleOf(m.createdBy.agentId) ?? 'a colleague')
        : 'the operator'
    agent.turns.markInfluenced(undefined, {
      messageId: `meeting:${m.meetingId}`,
      label: `${by} (meeting topic)`,
    })
  }
  return m.topic
}

/** An error text that may quote meeting topics (an ended or unknown meeting). */
export function quoting(core: DaemonCore, agent: LocalAgent, s: string): string {
  for (const m of core.mirror.meetings.values()) {
    if (m.topic && s.includes(m.topic)) topicOf(core, agent, m)
  }
  return s
}
