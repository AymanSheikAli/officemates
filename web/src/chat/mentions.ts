// Who a chat message is for. The composer shows the result before anything is sent, so what the person sees
// under "To" is exactly the list of agents that goes to the hub. Pure.

import type { AgentInfo } from '../../../src/shared/protocol'

export const EVERYONE = 'everyone'

/** What it takes to find an agent in a text. */
export type Named = Pick<AgentInfo, 'agentId' | 'name' | 'handle'>

/** Words that address the whole office. */
const EVERYONE_WORDS: ReadonlySet<string> = new Set(['everyone', 'all'])

/** A tag starts a word: "mail me@home.org" is not one. */
const TAG = /(^|[\s([{<"'“‘,;:/])@([a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9._-]*)?)/gi

/** Text in backticks is code: `@Injectable()` there is not a tag. */
const CODE = /(`{3,})[\s\S]*?(?:\1|$)|(`{1,2})(?!`)[^\n]*?[^`\n]\2(?!`)/g

/** What a tag being typed looks like, up to the caret. */
const OPEN_TAG = /(^|[\s([{<"'“‘,;:/])@([a-z0-9._-]*(?:@[a-z0-9._-]*)?)$/i

export interface Tag {
  /** Position of the "@" and of the character after the tag. */
  start: number
  end: number
  /** The agents it stands for: one, several when the name is shared, none when nobody has it. */
  ids: readonly string[]
  everyone: boolean
  /** As typed, without the "@". */
  name: string
}

/** The shortest tag that names this agent only: `api`, or `api@db-mini` when another agent is called api too. */
export function tagName(agent: Named, agents: Iterable<Named>): string {
  for (const other of agents)
    if (other.agentId !== agent.agentId && other.name === agent.name) return agent.handle
  return agent.name
}

function lookup(name: string, agents: readonly Named[]): string[] {
  const wanted = name.toLowerCase()
  const by = wanted.includes('@') ? (a: Named) => a.handle.toLowerCase() : (a: Named) => a.name.toLowerCase()
  return agents.filter((a) => by(a) === wanted).map((a) => a.agentId)
}

/**
 * Every tag in a text, in order. A full stop after a tag belongs to the sentence unless the name has it.
 * Code and package names (`@types/node`) are not tags.
 */
export function findTags(text: string, agents: readonly Named[]): Tag[] {
  const tags: Tag[] = []
  // Blanked with the same length, so the positions still fit the original text.
  const prose = text.replace(CODE, (code) => ' '.repeat(code.length))
  for (const m of prose.matchAll(TAG)) {
    if (prose[m.index + m[0].length] === '/') continue
    const start = m.index + (m[1] ?? '').length
    let name = m[2] ?? ''
    let ids = lookup(name, agents)
    while (ids.length === 0 && /[._-]$/.test(name)) {
      name = name.slice(0, -1)
      ids = lookup(name, agents)
    }
    const everyone = ids.length === 0 && EVERYONE_WORDS.has(name.toLowerCase())
    tags.push({ start, end: start + 1 + name.length, ids, everyone, name })
  }
  return tags
}

/** Where the composer writes to. */
export type Scope =
  /** The team chat. `keep`: who the previous message was for, still selected. */
  | { kind: 'team'; keep: readonly string[] }
  /** The chat with one agent; tags add others. */
  | { kind: 'agent'; agentId: string }

export interface Audience {
  ids: readonly string[]
  /** The whole office is meant, not a selection. */
  everyone: boolean
  /** Tags that do not name one agent: several agents have the name (`ids`), or nobody does (no `ids`). */
  problems: readonly TagProblem[]
}

export interface TagProblem {
  name: string
  ids: readonly string[]
}

export function audienceOf(text: string, scope: Scope, agents: readonly AgentInfo[]): Audience {
  const tags = findTags(text, agents)
  const problems = tags
    .filter((t) => !t.everyone && t.ids.length !== 1)
    .map((t) => ({ name: t.name, ids: t.ids }))
  const named = tags.flatMap((t) => (t.ids.length === 1 ? t.ids : []))
  const known = new Set(agents.map((a) => a.agentId))
  if (tags.some((t) => t.everyone)) {
    const online = agents.filter((a) => a.online).map((a) => a.agentId)
    return { ids: unique([...online, ...named]), everyone: true, problems }
  }
  if (scope.kind === 'agent') return { ids: unique([scope.agentId, ...named]), everyone: false, problems }
  if (named.length > 0) return { ids: unique(named), everyone: false, problems }
  const kept = scope.keep.filter((id) => known.has(id))
  if (kept.length > 0) return { ids: unique(kept), everyone: false, problems }
  return { ids: agents.filter((a) => a.online).map((a) => a.agentId), everyone: true, problems }
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)]
}

export interface OpenTag {
  /** Position of the "@". */
  start: number
  /** What was typed after it. */
  query: string
}

/** The tag the caret is in, while it is being typed. */
export function openTag(text: string, caret: number): OpenTag | null {
  const m = OPEN_TAG.exec(text.slice(0, caret))
  if (!m) return null
  return { start: m.index + (m[1] ?? '').length, query: m[2] ?? '' }
}

export type Suggestion =
  | { kind: 'agent'; agent: AgentInfo; tag: string }
  | { kind: 'everyone'; count: number }

export const SUGGESTIONS_MAX = 8

/** Agents for the tag menu: names that start with the query first, then those that contain it; online first. */
export function suggest(query: string, agents: readonly AgentInfo[]): Suggestion[] {
  const q = query.toLowerCase()
  const rank = (a: AgentInfo): number => {
    if (a.name.toLowerCase().startsWith(q) || a.handle.toLowerCase().startsWith(q)) return 0
    if (a.handle.toLowerCase().includes(q)) return 1
    if (q.length >= 2 && (a.role ?? '').toLowerCase().includes(q)) return 2
    return 3
  }
  const found = agents
    .map((agent) => ({ agent, r: rank(agent) }))
    .filter((x) => x.r < 3)
    .sort(
      (a, b) =>
        Number(b.agent.online) - Number(a.agent.online) ||
        a.r - b.r ||
        a.agent.handle.localeCompare(b.agent.handle),
    )
    .map<Suggestion>(({ agent }) => ({ kind: 'agent', agent, tag: tagName(agent, agents) }))
  const online = agents.filter((a) => a.online).length
  const list =
    online > 1 && EVERYONE.startsWith(q) ? [...found, { kind: 'everyone' as const, count: online }] : found
  if (list.length <= SUGGESTIONS_MAX) return list
  // The whole-office entry stays reachable however many agents match.
  const last = list[list.length - 1]
  const cut = list.slice(0, SUGGESTIONS_MAX)
  if (last?.kind === 'everyone') cut[cut.length - 1] = last
  return cut
}

/** The tag is typed to its end: it names one agent, or everybody, and no longer name starts the same way. */
export function isWhole(query: string, agents: readonly Named[]): boolean {
  const q = query.toLowerCase()
  const starts = (s: string): boolean => s.toLowerCase().startsWith(q)
  const longer = agents.filter((a) => starts(a.name) || starts(a.handle))
  if (longer.length === 0) return EVERYONE_WORDS.has(q)
  const only = longer.length === 1 ? longer[0] : undefined
  return only !== undefined && lookup(q, [only]).length === 1 && !(EVERYONE !== q && EVERYONE.startsWith(q))
}

/** Puts a chosen tag in place of the one being typed. */
export function completeTag(
  text: string,
  caret: number,
  tag: OpenTag,
  name: string,
): { text: string; caret: number } {
  const after = text.slice(caret)
  const gap = /^\s/.test(after) ? '' : ' '
  const head = `${text.slice(0, tag.start)}@${name}${gap}`
  return { text: head + after, caret: head.length + (gap ? 0 : 1) }
}

/** The name somebody probably meant with a tag nobody has: at most two typing mistakes away. */
export function closestName(name: string, agents: readonly AgentInfo[]): AgentInfo | null {
  const wanted = name.toLowerCase()
  const limit = wanted.length < 4 ? 1 : 2
  let best: AgentInfo | null = null
  let bestCost = limit + 1
  for (const a of agents) {
    const cost = distance(wanted, a.name.toLowerCase())
    if (cost < bestCost) {
      best = a
      bestCost = cost
    }
  }
  return best
}

/** Edits between two short names, with a swap of two letters counted once. */
function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3
  let before: number[] = []
  let above = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1]
      let cost = Math.min(
        (above[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (above[j - 1] as number) + (same ? 0 : 1),
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        cost = Math.min(cost, (before[j - 2] as number) + 1)
      row.push(cost)
    }
    before = above
    above = row
  }
  return above[b.length] as number
}
