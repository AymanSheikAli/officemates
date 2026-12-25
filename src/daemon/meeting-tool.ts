import type { ToolResult } from '../shared/ipc'
import { LIMITS } from '../shared/limits'
import { isOperatorName } from '../shared/operator-name'
import type { Meeting } from '../shared/protocol'
import { cleanLine, cleanMultiline } from '../shared/text'
import type { DaemonCore } from './core'
import { isoSeconds } from './format'
import type { LocalAgent } from './registry'
import { isActiveMember, resolveMeeting, resolveTarget } from './targets'
import { fail, quoting, redactionNote, targetContext, text, topicOf } from './tool-helpers'
import type { ToolArgs } from './tool-schemas'

// The meeting tool: start, join, leave, end, list.

export async function meetingTool(
  core: DaemonCore,
  agent: LocalAgent,
  a: ToolArgs<'meeting'>,
): Promise<ToolResult> {
  switch (a.action) {
    case 'list':
      return listMeetings(core, agent)
    case 'start': {
      const rawTopic = a.topic?.trim()
      if (!rawTopic) return fail('A meeting needs a topic.')
      if (isOperatorName(rawTopic))
        return fail(
          `A meeting cannot be called '${rawTopic}': messages to that name go to the operator, not to the meeting. Pick another topic.`,
        )
      const topic = core.scrubText(rawTopic)
      const agenda = a.agenda?.trim() ? core.scrubText(a.agenda.trim()) : undefined
      const names = typeof a.with === 'string' ? a.with.split(/[,\n]/) : (a.with ?? [])
      const invite: string[] = []
      const labels: string[] = []
      const errors: string[] = []
      for (const n of names.map((x) => x.trim()).filter(Boolean)) {
        if (isOperatorName(n)) {
          errors.push('The operator sees every meeting; write to them with send to "operator".')
          continue
        }
        const r = resolveTarget(n, targetContext(core, agent))
        if ('error' in r) errors.push(r.error)
        else if (r.kind !== 'agent') errors.push(`${n} is a meeting, not a colleague.`)
        else if (!invite.includes(r.agent.agentId)) {
          invite.push(r.agent.agentId)
          labels.push(r.agent.handle)
        }
      }
      if (errors.length > 0) return fail(`Could not start the meeting: ${errors.join(' ')}`)
      const frame: Parameters<DaemonCore['hubRequest']>[0] = {
        t: 'meeting.start',
        by: agent.agentId,
        topic: cleanLine(topic.text, LIMITS.TOPIC_MAX),
        invite: invite.slice(0, LIMITS.MEETING_INVITE_MAX),
      }
      if (agenda) (frame as { agenda?: string }).agenda = cleanMultiline(agenda.text, LIMITS.AGENDA_MAX)
      const res = await core.hubRequest<{ meeting: Meeting }>(frame)
      core.mirror.applyMeeting(res.meeting)
      const m = res.meeting
      const who = labels.length > 0 ? ` with ${labels.join(', ')}` : ''
      return text(
        `Started meeting '${m.topic}' (${m.meetingId})${who}. Invitees are members right away and get a notice. Post with send to '${m.topic}' or ${m.meetingId}; end it with meeting action=end and a summary. The hub ends it after ${m.maxTurns} turns or at ${isoSeconds(m.deadline)}.${redactionNote(topic, 'topic')}${redactionNote(agenda, 'agenda')}`,
      )
    }
    case 'join':
    case 'leave':
    case 'end': {
      const ref = a.meeting ?? a.topic
      if (!ref) return fail('Say which meeting (its id or topic).')
      const r = resolveMeeting(ref, targetContext(core, agent), { includeNotJoined: a.action === 'join' })
      if ('error' in r) return fail(quoting(core, agent, r.error))
      const m = r.meeting
      if (a.action === 'join') {
        const res = await core.hubRequest<{ meeting: Meeting }>({
          t: 'meeting.join',
          meetingId: m.meetingId,
          agentId: agent.agentId,
        })
        core.mirror.applyMeeting(res.meeting)
        return text(
          `Joined '${topicOf(core, agent, res.meeting)}' (${res.meeting.meetingId}). Members: ${memberLabels(core, res.meeting).join(', ')}.`,
        )
      }
      if (a.action === 'leave') {
        const res = await core.hubRequest<{ meeting: Meeting }>({
          t: 'meeting.leave',
          meetingId: m.meetingId,
          agentId: agent.agentId,
        })
        core.mirror.applyMeeting(res.meeting)
        return text(
          `Left '${topicOf(core, agent, res.meeting)}'.${res.meeting.status === 'ended' ? ' Nobody else was in it, so it ended.' : ''}`,
        )
      }
      const summary = a.summary?.trim() ? core.scrubText(a.summary.trim()) : undefined
      const frame: Parameters<DaemonCore['hubRequest']>[0] = {
        t: 'meeting.end',
        meetingId: m.meetingId,
        by: agent.agentId,
      }
      if (summary) (frame as { summary?: string }).summary = cleanMultiline(summary.text, LIMITS.SUMMARY_MAX)
      const res = await core.hubRequest<{ meeting: Meeting }>(frame)
      core.mirror.applyMeeting(res.meeting)
      return text(
        `Ended '${topicOf(core, agent, res.meeting)}'.${summary ? ' The summary went to every member.' : ''}${redactionNote(summary, 'summary')}`,
      )
    }
  }
}

function memberLabels(core: DaemonCore, m: Meeting): string[] {
  return m.members
    .filter((x) => x.leftAt === undefined)
    .map((x) => (x.kind === 'operator' ? 'operator' : (core.mirror.handleOf(x.id) ?? x.id)))
}

function listMeetings(core: DaemonCore, agent: LocalAgent): ToolResult {
  const all = [...core.mirror.meetings.values()].filter((m) => m.status !== 'ended')
  if (all.length === 0)
    return text('No active meetings. Start one with meeting action=start, a topic and who to invite.')
  const mine = all.filter((m) => isActiveMember(m, agent.agentId))
  const others = all.filter((m) => !isActiveMember(m, agent.agentId))
  const line = (m: Meeting) =>
    `- '${topicOf(core, agent, m)}' (${m.meetingId}) · ${m.status} · ${m.turns}/${m.maxTurns} turns · ${memberLabels(core, m).join(', ')}`
  const out: string[] = []
  if (mine.length > 0) out.push('Your meetings:', ...mine.map(line))
  if (others.length > 0)
    out.push('Other active meetings (join with meeting action=join):', ...others.map(line))
  return text(out.join('\n'))
}
