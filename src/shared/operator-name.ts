import { TEAM_ROOM_ID } from './protocol'

/** How the person who runs the office is named as the sender of a message. */
export const OPERATOR_LABEL = 'operator (hub)'

/** The same person in a file that others may read. */
export const PERSON = 'the person in the office'

/**
 * What the hub tells a meeting is written for the agents, who know this person as the operator. People read the
 * summary of a meeting in a place of its own, so the notice that it ended does not repeat it.
 */
export function noticeForPeople(notice: string, person: string): string {
  return notice
    .replace(/\nSummary \(written by [\s\S]*$/, '')
    .replace(/^The operator(?= resumed this meeting\.$)/, person.charAt(0).toUpperCase() + person.slice(1))
    .replace(/^(Meeting '.*' was ended by )the operator\.$/, `$1${person}.`)
}

/** The person who runs the office, by the names a model may use for them. The hub reserves these names. */
const OPERATOR_NAMES = new Set(['operator', OPERATOR_LABEL, 'human', 'user', 'team', TEAM_ROOM_ID])

/** Whether text sent to this name goes to the operator. No agent and no meeting can have such a name. */
export function isOperatorName(raw: string): boolean {
  return OPERATOR_NAMES.has(raw.trim().replace(/^@/, '').toLowerCase())
}
