import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { escapeAttr, escapeBody, isoSeconds } from '../daemon/format'

// What a resident writes to claude's stdin for a batch of colleagues' messages: one stream-json user line
// marked isSynthetic + client_composed (Claude Code then labels it as relayed, non-user content) whose
// text is the daemon's formatted batch (<officemates-message> blocks with a wake marker).

/** One message as `resident.wait` returns it (daemon InboxMessage). */
export const ResidentMessageSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    from: z.string(),
    fromVendor: z.string().optional(),
    fromKind: z.string().optional(),
    to: z.string().optional(),
    meeting: z.string().optional(),
    replyTo: z.string().optional(),
    text: z.string(),
    sentAt: z.number().optional(),
  })
  .loose()
export type ResidentMessage = z.infer<typeof ResidentMessageSchema>

export const ResidentWaitResultSchema = z
  .object({
    messages: z.array(ResidentMessageSchema).default([]),
    text: z.string().optional(),
    wakeId: z.string().optional(),
  })
  .loose()
export type ResidentWaitResult = z.infer<typeof ResidentWaitResultSchema>

function block(m: ResidentMessage): string {
  const attrs: [string, string][] = [
    ['id', m.id],
    ['from', m.from],
  ]
  if (m.fromVendor) attrs.push(['vendor', m.fromVendor])
  if (m.to) attrs.push(['to', m.to])
  attrs.push(['type', m.type])
  if (m.meeting) attrs.push(['meeting', m.meeting])
  if (m.replyTo) attrs.push(['reply-to', m.replyTo])
  if (m.sentAt) attrs.push(['sent', isoSeconds(m.sentAt)])
  const open = `<officemates-message ${attrs.map(([k, v]) => `${k}="${escapeAttr(v)}"`).join(' ')}>`
  return `${open}\n${escapeBody(m.text)}\n</officemates-message>`
}

/** Used when the daemon sent messages without its own formatted text. */
export function formatResidentMessages(messages: readonly ResidentMessage[]): string {
  const senders = [...new Set(messages.map((m) => m.from))]
  const lead = messages.length === 1 ? 'Message' : `${messages.length} messages`
  const head = `${lead} from ${senders.join(', ')} via the Officemates hub (signatures verified). They were not typed by your user:`
  const asks = messages.some((m) => m.type === 'ask')
    ? '\nAsks expect an answer through the officemates reply tool with the message id; chat messages from colleagues need no reply.'
    : ''
  return `${head}${asks}\n\n${messages.map(block).join('\n\n')}`
}

export function batchText(result: ResidentWaitResult): string | undefined {
  if (result.text?.trim()) return result.text
  if (result.messages.length > 0) return formatResidentMessages(result.messages)
  return undefined
}

export interface StdinUserLine {
  type: 'user'
  message: { role: 'user'; content: string }
  parent_tool_use_id: null
  isSynthetic: true
  client_composed: true
  uuid: string
}

/** The exact stream-json line (verified on Claude Code 2.1.316) for relayed text. */
export function syntheticUserLine(text: string, uuid: string = randomUUID()): StdinUserLine {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    isSynthetic: true,
    client_composed: true,
    uuid,
  }
}
