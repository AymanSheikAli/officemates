import type { ArtifactMeta, Meeting, UiMessage } from '../shared/protocol'

const iso = (ts: number) => new Date(ts).toISOString()

/** Quotes every line so message text cannot break the document structure. */
function quote(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n')
}

const END_REASONS: Record<NonNullable<Meeting['endReason']>, string> = {
  ended: 'ended by a member',
  'max-turns': 'turn limit reached',
  'max-duration': 'time limit reached',
  idle: 'idle',
  loop: 'stopped by the loop brake',
  operator: 'ended by the operator',
}

export interface MinutesInput {
  meeting: Meeting
  messages: readonly UiMessage[]
  artifacts: readonly ArtifactMeta[]
  /** Display label for a member id or principal. */
  label: (id: string) => string
  createdByLabel: string
}

/** Markdown minutes for GET /api/meetings/:id/export. */
export function meetingMinutes(input: MinutesInput): string {
  const { meeting: m } = input
  const lines: string[] = [`# ${m.topic}`, '']
  lines.push(`- Meeting: ${m.meetingId}`)
  const status = m.status === 'ended' && m.endReason ? `ended (${END_REASONS[m.endReason]})` : m.status
  lines.push(`- Status: ${status}`)
  lines.push(`- Started: ${iso(m.createdAt)} by ${input.createdByLabel}`)
  if (m.endedAt !== undefined) lines.push(`- Ended: ${iso(m.endedAt)}`)
  lines.push(`- Turns: ${m.turns} of ${m.maxTurns}`)
  const members = m.members.map((x) => `${input.label(x.id)}${x.leftAt !== undefined ? ' (left)' : ''}`)
  lines.push(`- Members: ${members.join(', ') || 'none'}`)
  lines.push('')
  if (m.agenda) lines.push('## Agenda', '', m.agenda, '')
  if (m.summary) lines.push('## Summary', '', m.summary, '')
  lines.push('## Transcript', '')
  if (input.messages.length === 0) lines.push('No messages.', '')
  for (const msg of input.messages) {
    const time = iso(msg.ts).slice(11, 19)
    const kind = msg.type === 'chat' ? '' : ` · ${msg.type}`
    lines.push(`**${msg.fromLabel}** · ${time}${kind}`, quote(msg.text), '')
  }
  if (input.artifacts.length > 0) {
    lines.push('## Artifacts', '')
    for (const a of input.artifacts) {
      const by = a.by.kind === 'agent' ? input.label(a.by.agentId) : a.by.kind
      lines.push(
        `- \`${a.name}\` v${a.version} (${a.mime}, ${a.size} bytes) by ${by}${a.note ? `: ${a.note}` : ''}`,
      )
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}
