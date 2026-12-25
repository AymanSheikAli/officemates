import { type FormattedBatch, formatBatch, TOOL_LIMITS } from '../daemon/format'
import { scrub } from '../daemon/policy/scrub'
import { resolveTarget, type TargetContext } from '../daemon/targets'
import type { InboxItem } from '../daemon/types'
import { OfficematesError } from '../shared/errors'
import { newMessageId } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import { isOperatorName } from '../shared/operator-name'
import {
  type AgentInfo,
  type ArtifactRef,
  type Meeting,
  type MessageType,
  type Redactions,
  type Target,
  TEAM_ROOM_ID,
  type UnsignedEnvelope,
} from '../shared/protocol'
import { cleanMultiline } from '../shared/text'
import type { HubCore } from './core'
import type { AgentRow } from './db'
import type { LinkRow, Mail } from './db-links'
import type { LinkCall, LinkSession } from './link-session'
import { handleList } from './views'

export interface ToolText {
  text: string
  isError?: boolean
}

export const ok = (text: string): ToolText => ({ text })
export const fail = (text: string): ToolText => ({ text, isError: true })

export const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** Text a linked app wrote, with its secrets taken out. */
export interface Scrubbed {
  text: string
  redactions?: Redactions
  /** What to tell the app about it; starts with a space, or is empty. */
  note: string
}

export interface Recipient {
  target: Target
  label: string
}

export const OPERATOR: Recipient = { target: { kind: 'room', roomId: TEAM_ROOM_ID }, label: 'the operator' }

/** Longest list of the other agents a message went to. */
const ALSO_SENT_MAX = 300
/** Room for the longest message, also when it is full of our own tags, whose escaping makes it longer. */
const BODY_MAX = LIMITS.TEXT_MAX * 1.25

const repeatNote = (m: Mail): string =>
  `Message ${m.envelope.id} may be a repeat: an earlier answer with it may not have reached you. If you have already dealt with it, do not do it again.`

/** One call of a linked app: who is calling, and what all of its tools need from the hub. */
export class LinkContext {
  constructor(
    readonly core: HubCore,
    readonly link: LinkRow,
    readonly session: LinkSession,
    readonly call: LinkCall,
  ) {}

  get agent(): AgentRow {
    return this.core.directory.liveAgent(this.link.agentId)
  }

  get handle(): string {
    return this.core.handleOf(this.link.agentId)
  }

  // ---------- finding people and meetings ----------

  agents(): AgentInfo[] {
    const machines = new Map(this.core.db.listDevices().map((d) => [d.id, d]))
    return this.core.db
      .listAgents()
      .filter((a) => machines.get(a.deviceId)?.status === 'approved')
      .map((a) => this.core.agentView(a, machines.get(a.deviceId)?.name))
  }

  meetings(): Meeting[] {
    return this.core.db.listOpenMeetings().map((r) => this.core.meetingView(r))
  }

  directory(): TargetContext {
    return { selfId: this.link.agentId, agents: this.agents(), meetings: this.meetings() }
  }

  /** The `to` of send and ask. */
  recipient(to: string): Recipient {
    if (isOperatorName(to)) return OPERATOR
    if (!this.link.peerTalk) {
      throw new OfficematesError('forbidden', "this connection only talks with the operator: use 'operator'")
    }
    const found = resolveTarget(to, this.directory())
    if ('error' in found) throw new OfficematesError('not_found', found.error.replace(/\.$/, ''))
    if (found.kind === 'agent') {
      return { target: { kind: 'agent', agentId: found.agent.agentId }, label: found.agent.handle }
    }
    const { meetingId, topic } = found.meeting
    return { target: { kind: 'room', roomId: meetingId }, label: `meeting '${topic}'` }
  }

  // ---------- writing ----------

  /**
   * There is no daemon on the app's side to do this, so secrets are taken out before anything is stored.
   * Control characters go first: without them a secret they cut in two would be whole again.
   */
  scrub(raw: string, what: string): Scrubbed {
    this.session.chargeScrub(this.call, raw.length)
    const { text, count, kinds } = scrub(cleanMultiline(raw, Number.MAX_SAFE_INTEGER))
    if (count === 0) return { text, note: '' }
    return {
      text,
      redactions: { count, kinds: kinds.slice(0, 50).map((k) => k.slice(0, 40)) },
      note: ` Officemates redacted ${plural(count, 'secret')} (${kinds.join(', ')}) from your ${what} before it was stored.`,
    }
  }

  /** `scrub` for a message. One that the limits would refuse is refused before any work goes into it. */
  scrubMessage(raw: string, what: string): Scrubbed {
    this.core.messaging.checkBudget(this.agent, Buffer.byteLength(raw), this.core.now())
    return this.scrub(raw, what)
  }

  /** `message`: scrubbed text. */
  send(
    to: Target,
    type: MessageType,
    message: Pick<Scrubbed, 'text' | 'redactions'>,
    extra: { replyTo?: string; artifact?: ArtifactRef } = {},
  ): { id: string; waits: boolean } {
    const { text } = message
    if (!text.trim()) throw new OfficematesError('bad_request', 'the message is empty')
    if (text.length > LIMITS.TEXT_MAX) {
      throw new OfficematesError('too_large', `messages are limited to ${LIMITS.TEXT_MAX} characters`)
    }
    const now = this.core.now()
    const { agent } = this
    const unsigned: UnsignedEnvelope = {
      v: 1,
      id: newMessageId(now),
      ts: now,
      from: { kind: 'agent', agentId: agent.id, deviceId: agent.deviceId },
      to,
      type,
      text,
      ...extra,
      ...(message.redactions ? { redactions: message.redactions } : {}),
    }
    const envelope = { ...unsigned, sig: this.core.links.sign(unsigned) }
    const { deliveredTo, queued } = this.core.messaging.agentSend(agent.deviceId, envelope, now)
    return { id: envelope.id, waits: to.kind === 'agent' && deliveredTo === 0 && queued > 0 }
  }

  // ---------- reading ----------

  /**
   * Renders as many messages as fit in one answer, and puts those in it. The operator's words are marked as
   * not typed by the app's user: no setting on the app's side could say otherwise.
   */
  handOver(mail: readonly Mail[]): FormattedBatch {
    const batch = formatBatch(
      mail.map((m) => this.inboxItem(m)),
      { operatorTrust: 'peer', ...TOOL_LIMITS, maxBodyChars: BODY_MAX, mode: 'tool' },
    )
    const ids = batch.included.map((i) => i.item.envelope.id)
    this.session.take(this.call, ids)
    const included = new Set(ids)
    const repeats = mail.filter((m) => m.repeat && included.has(m.envelope.id)).map(repeatNote)
    const notes = [...repeats, ...this.alsoSentTo(ids)]
    return notes.length > 0 ? { ...batch, text: `${batch.text}\n\n${notes.join('\n')}` } : batch
  }

  private inboxItem(m: Mail): InboxItem {
    const { from } = m.envelope
    // Another agent may have written the topic, and not every link may read what they write.
    const topic = this.link.peerTalk ? m.meetingTopic : null
    const sender = from.kind === 'agent' ? this.core.db.getAgent(from.agentId) : undefined
    const fromLabel =
      from.kind === 'agent'
        ? this.core.handleOf(from.agentId)
        : from.kind === 'operator'
          ? 'operator (hub)'
          : 'officemates (hub)'
    return {
      seq: 0,
      envelope: m.envelope,
      ui: { fromLabel, ...(topic !== null ? { roomTopic: topic } : {}) },
      receivedAt: m.receivedAt,
      state: 'pending',
      fromLabel,
      ...(sender ? { fromVendor: sender.vendor } : {}),
    }
  }

  /**
   * Several agents with the same message must not all start the same job. A link that only talks with the
   * operator does not learn who they are.
   */
  private alsoSentTo(messageIds: readonly string[]): string[] {
    const lines: string[] = []
    const handles = this.core.handleLookup()
    for (const [id, recipients] of this.core.db.operatorRecipients(messageIds, LIMITS.ACK_BATCH_MAX)) {
      const others = recipients.map((r) => r.agentId).filter((a) => a !== this.link.agentId)
      if (others.length === 0) continue
      const who = this.link.peerTalk
        ? handleList(others, handles, ALSO_SENT_MAX)
        : plural(others.length, 'other agent')
      lines.push(`Message ${id} also went to ${who}.`)
    }
    return lines
  }
}
