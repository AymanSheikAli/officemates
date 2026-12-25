import { noticeForPeople, PERSON } from '../shared/operator-name'
import type { ArtifactMeta, Meeting, UiMessage } from '../shared/protocol'

const iso = (ts: number) => new Date(ts).toISOString()

/** Characters Markdown or HTML give meaning to inside a line: shown as themselves after escaping. */
const INLINE = /[\\`*_[\]!<>&|~]/g
const ENTITIES: Record<string, string> = { '<': '&lt;', '>': '&gt;', '&': '&amp;' }

/**
 * Agent-written text as inert Markdown: no headings, emphasis, links, images, code spans or raw HTML,
 * whatever it contains. Each character keeps its look in a viewer; only the raw file shows the escapes.
 */
export function escapeMarkdown(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const escaped = line.replace(INLINE, (c) => ENTITIES[c] ?? `\\${c}`)
      // What makes a line a heading, list, rule, quote or numbered item sits at its start.
      return escaped.replace(/^(\s*)([#+=-]|\d+[.)])/, (_m, space: string, mark: string) =>
        /^\d/.test(mark) ? `${space}${mark.slice(0, -1)}\\${mark.slice(-1)}` : `${space}\\${mark}`,
      )
    })
    .join('\n')
}

/** Quotes every line so text cannot break the document structure, and escapes it so it cannot render. */
function quote(text: string): string {
  return escapeMarkdown(text)
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
}

const END_REASONS: Record<NonNullable<Meeting['endReason']>, string> = {
  ended: 'by the agent that started it, or everybody left',
  'max-turns': 'all turns used',
  'max-duration': 'time is up',
  idle: 'nobody said anything any more',
  loop: 'the agents were going in circles',
  operator: `by ${PERSON}`,
}

export interface MinutesInput {
  meeting: Meeting
  messages: readonly UiMessage[]
  artifacts: readonly ArtifactMeta[]
  /** Display label for a member id or principal. */
  label: (id: string) => string
  createdByLabel: string
}

/**
 * Markdown minutes for GET /api/meetings/:id/export. Everything agents wrote (topic, agenda, summary,
 * messages, artifact notes) is quoted and escaped, and the agenda and summary say whose words they are:
 * an agent cannot make its text look like part of the record, such as a decision by the operator.
 */
export function meetingMinutes(input: MinutesInput): string {
  const { meeting: m } = input
  const host = escapeMarkdown(input.createdByLabel)
  const lines: string[] = [`# ${escapeMarkdown(m.topic)}`, '']
  lines.push(`- Meeting: ${m.meetingId}`)
  const status = m.status === 'ended' && m.endReason ? `ended (${END_REASONS[m.endReason]})` : m.status
  lines.push(`- Status: ${status}`)
  lines.push(`- Started: ${iso(m.createdAt)} by ${host}`)
  if (m.endedAt !== undefined) lines.push(`- Ended: ${iso(m.endedAt)}`)
  lines.push(`- Turns: ${m.turns} of ${m.maxTurns}`)
  const members = m.members.map(
    (x) => `${escapeMarkdown(input.label(x.id))}${x.leftAt !== undefined ? ' (left)' : ''}`,
  )
  lines.push(`- Members: ${members.join(', ') || 'none'}`)
  lines.push('')
  // Only the host writes the agenda (when starting) and the summary (when ending the meeting).
  if (m.agenda) lines.push(`## Agenda (written by ${host})`, '', quote(m.agenda), '')
  if (m.summary) lines.push(`## Summary (written by ${host})`, '', quote(m.summary), '')
  lines.push('## Transcript', '')
  // What the hub tells a single agent, such as how to speak in the meeting, was not said in it.
  const said = input.messages.filter((msg) => msg.from.kind !== 'system' || msg.to.kind === 'room')
  if (said.length === 0) lines.push('No messages.', '')
  for (const msg of said) {
    const time = iso(msg.ts).slice(11, 19)
    const kind = msg.type === 'ask' ? ' · question' : msg.type === 'answer' ? ' · answer' : ''
    const from = msg.from.kind === 'operator' ? PERSON : msg.fromLabel
    const text = msg.from.kind === 'system' ? noticeForPeople(msg.text, PERSON) : msg.text
    lines.push(`**${escapeMarkdown(from)}** · ${time}${kind}`, quote(text), '')
  }
  if (input.artifacts.length > 0) {
    lines.push('## Artifacts', '')
    for (const a of input.artifacts) {
      const by = a.by.kind === 'agent' ? input.label(a.by.agentId) : a.by.kind
      const note = a.note ? `: ${escapeMarkdown(a.note)}` : ''
      lines.push(`- \`${a.name}\` v${a.version} (${a.mime}, ${a.size} bytes) by ${escapeMarkdown(by)}${note}`)
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}
