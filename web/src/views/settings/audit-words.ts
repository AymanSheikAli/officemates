// The activity log in plain words. The hub writes short codes such as `pair.ok`; an entry whose code is not
// known here is shown with its code, so nothing is ever left out.

import type { AuditRow } from '../../net/api'
import { count } from '../../ui/format'
import { allows, levelName } from '../levels'

type Row = Pick<AuditRow, 'action' | 'actor' | 'target' | 'detail'>
/** The name of an agent by its id, if it is still around. */
export type NameOf = (agentId: string) => string | undefined

const ACTORS: Record<string, string> = { operator: 'You', cli: 'Command line', hub: 'Office' }

/** These come from somebody who had not proved who they are. */
const STRANGERS: Record<string, string> = {
  'pair.ok': 'New computer',
  'pair.fail': 'Unknown computer',
  'device.auth_fail': 'Unknown computer',
  'login.fail': 'Unknown browser',
  'link.fail': 'Unknown app',
  'audit.suppressed': 'Office',
}

/** Who did it. */
export function actorOf(row: Row): string {
  if (row.actor === 'anonymous') return STRANGERS[row.action] ?? 'Unknown'
  if (row.actor === 'device') return text(row.detail, 'name') ?? 'A computer'
  return ACTORS[row.actor] ?? row.actor
}

type Detail = AuditRow['detail']

const text = (d: Detail, key: string): string | undefined => {
  const v = d[key]
  return typeof v === 'string' && v !== '' ? v : undefined
}
const number = (d: Detail, key: string): number => {
  const v = d[key]
  return typeof v === 'number' ? v : 0
}
const from = (d: Detail): string => {
  const ip = text(d, 'ip')
  return ip ? ` from ${ip}` : ''
}
/** Failures that repeat within an hour are written as one entry. */
const refused = (one: string, many: string) => (d: Detail) => {
  const n = number(d, 'repeated')
  return `Refused ${n > 0 ? count(n, `more ${one}`, `more ${many}`) : `a ${one}`}${from(d)}`
}
const renamed = (d: Detail): string =>
  `Renamed ${text(d, 'from') ?? 'it'} to ${text(d, 'to') ?? 'a new name'}`
const meeting = (verb: string) => (d: Detail) => `${verb} the meeting “${text(d, 'topic') ?? ''}”`

/** "backend", "backend and frontend", "5 agents". */
function named(ids: unknown, nameOf: NameOf): string {
  if (!Array.isArray(ids) || ids.length === 0) return 'the office'
  const names = ids.map((id) => nameOf(String(id)))
  if (ids.length > 2 || names.includes(undefined)) return count(ids.length, 'agent')
  return names.join(' and ')
}

type Say = (d: Detail, nameOf: NameOf, target: string) => string

const WORDS: Record<string, Say> = {
  'hub.start': () => 'The office started',
  'hub.pause': () => 'Paused the office',
  'hub.resume': () => 'Resumed the office',

  'login.ok': (d) => `Signed in${text(d, 'browser') ? `, ${text(d, 'browser')}` : ''}`,
  'login.fail': refused('sign-in', 'sign-ins'),
  'login.link_create': () => 'Made a sign-in link',
  logout: () => 'Signed out',
  'session.sign_out': () => 'Signed out another browser',
  'session.sign_out_others': (d) => `Signed out ${count(number(d, 'count'), 'other browser')}`,
  'operator.sign_out_all': () => 'Signed out every browser',

  'invite.create': () => 'Made a code for a new computer',
  'invite.revoke': () => 'Took back a code for a new computer',
  'pair.ok': (d) =>
    `${text(d, 'name') ?? 'A computer'} ${text(d, 'status') === 'pending' ? 'asked to join' : 'joined'}`,
  'pair.fail': refused('request to join', 'requests to join'),
  'device.approve': (d) => `Let ${text(d, 'name') ?? 'a computer'} in`,
  'device.revoke': (d) => `Removed ${text(d, 'name') ?? 'a computer'}`,
  'device.rename': renamed,
  'device.local_policy': (d) => {
    const after = d.after as Parameters<typeof allows>[0] | null | undefined
    return after?.maxLevel ? `Changed what it allows. ${allows(after)}` : 'Changed what it allows'
  },
  'device.clear_queue': (d) => `Dropped ${count(number(d, 'messages'), 'waiting message')}`,
  'device.auth_fail': refused('connection', 'connections'),
  'device.preauth_pressure': () => 'Turned connections away, because too many came at once',

  'agent.rename': renamed,
  'agent.forget': (d) => `Removed ${text(d, 'handle') ?? 'an agent'}`,
  'policy.agent_level': (d, nameOf, target) =>
    `Set ${nameOf(target) ?? 'an agent'} to ${levelName(text(d, 'level') ?? 'another level')}`,
  'policy.change': () => 'Changed the safety settings',
  'approval.decide': (d, nameOf) => {
    const agent = nameOf(text(d, 'agentId') ?? '')
    const what = `${d.decision === 'allow' ? 'Allowed' : 'Denied'} ${text(d, 'tool') ?? 'a step'}`
    return agent ? `${what} for ${agent}` : what
  },

  'operator.say': (d, nameOf) => `Wrote to ${named(d.recipients, nameOf)}`,
  'meeting.start': meeting('Started'),
  'meeting.end': meeting('Ended'),
  'meeting.resume': meeting('Continued'),
  'artifact.delete': (_d, _nameOf, target) => `Deleted the file ${target}`,
  'artifact.others': (d, _nameOf, target) =>
    d.allowed
      ? `Let every agent replace the file ${target}`
      : `Only its owner can replace the file ${target}`,

  'link.create': (d) => `Connected the app ${text(d, 'name') ?? ''}`,
  'link.peer_talk': (d) =>
    d.peerTalk
      ? `Let other agents write to ${text(d, 'name') ?? 'an app'}`
      : `Stopped other agents writing to ${text(d, 'name') ?? 'an app'}`,
  'link.revoke': (d) => `Removed the app ${text(d, 'name') ?? ''}`,
  'link.fail': refused('connection', 'connections'),

  'audit.suppressed': (d) =>
    number(d, 'count') > 0
      ? `Left out ${count(number(d, 'count'), 'entry', 'entries')} of the same kind`
      : 'Too many entries of one kind. More of them are only counted for an hour',
}

/** What happened, in one line. */
export function inWords(row: Row, nameOf: NameOf): string {
  return WORDS[row.action]?.(row.detail, nameOf, row.target ?? '').trim() ?? row.action
}
