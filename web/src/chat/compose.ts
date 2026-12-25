// What stands between a written message and sending it. Pure.

import { LIMITS } from '../../../src/shared/limits'
import { type AgentInfo, RECIPIENTS_MAX } from '../../../src/shared/protocol'
import { type Audience, closestName, findTags, type Named } from './mentions'

export type Obstacle =
  /** Several agents have the name: the person picks one. */
  | { kind: 'shared'; name: string; ids: readonly string[] }
  /** Nobody has the name. It can be meant as plain text, so sending again sends it. */
  | { kind: 'unknown'; name: string; closest: string | null }
  | { kind: 'nobody' }
  | { kind: 'too-many'; count: number }
  | { kind: 'too-long'; over: number }

export function obstacle(
  text: string,
  audience: Audience | null,
  agents: readonly AgentInfo[],
): Obstacle | null {
  const over = text.length - LIMITS.TEXT_MAX
  if (over > 0) return { kind: 'too-long', over }
  if (!audience) return null
  const shared = audience.problems.find((p) => p.ids.length > 1)
  if (shared) return { kind: 'shared', name: shared.name, ids: shared.ids }
  if (audience.ids.length > RECIPIENTS_MAX) return { kind: 'too-many', count: audience.ids.length }
  const unknown = audience.problems[0]
  if (unknown) {
    const closest = closestName(unknown.name, agents)
    return { kind: 'unknown', name: unknown.name, closest: closest?.agentId ?? null }
  }
  return audience.ids.length === 0 ? { kind: 'nobody' } : null
}

/** Puts another name into every tag that says `name`. */
export function retag(text: string, name: string, to: string, agents: readonly Named[]): string {
  let out = ''
  let from = 0
  for (const t of findTags(text, agents)) {
    if (t.name.toLowerCase() !== name.toLowerCase()) continue
    out += `${text.slice(from, t.start)}@${to}`
    from = t.end
  }
  return out + text.slice(from)
}

/** Takes one agent out of the text's tags: the name stays as a word, without the "@". */
export function untag(text: string, agentId: string, agents: readonly Named[]): string {
  let out = ''
  let from = 0
  for (const t of findTags(text, agents)) {
    if (!t.ids.includes(agentId)) continue
    out += text.slice(from, t.start)
    from = t.start + 1
  }
  return out + text.slice(from)
}
