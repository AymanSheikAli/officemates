// What a tool call would do, field by field, for the person who decides about it in the office. A field that
// was cut or had a secret in it says so, and the office refuses to allow a request it cannot show completely.

import { canonicalJson } from '../shared/canonical'
import { sha256Hex } from '../shared/crypto'
import { LIMITS } from '../shared/limits'
import type { ApprovalField, ApprovalRequest } from '../shared/protocol'
import { cut } from '../shared/text'
import type { ScrubResult } from './policy/scrub'

export type ExactInput = Pick<ApprovalRequest, 'inputSha256'> & { fields: ApprovalField[]; complete: boolean }

type Scrub = (text: string) => ScrubResult

const NAME_MAX = 60
/** How far a value is searched for secrets. One that starts right before the cut has to be found, too. */
const SEARCH_MAX = 64 * 1024
/** Up to this length a value may be a secret that only the name of its field gives away. */
const NAMED_SECRET_MAX = 512

function describeField(name: string, raw: unknown, room: number, scrub: Scrub): ApprovalField {
  const whole = typeof raw === 'string' ? raw : (JSON.stringify(raw, null, 2) ?? '')
  const start = cut(whole, SEARCH_MAX)
  const clean = scrub(start)
  let text = clean.text
  let redacted = clean.count > 0
  if (!redacted && typeof raw !== 'object' && whole.length <= NAMED_SECRET_MAX) {
    const named = scrub(JSON.stringify({ [name]: raw }))
    if (named.count > 0) {
      text = `[REDACTED:${named.kinds[0]}]`
      redacted = true
    }
  }
  const value = cut(text, Math.min(LIMITS.APPROVAL_FIELD_MAX, room))
  const truncated = value.length < text.length || start.length < whole.length
  return { name: cut(scrub(name).text, NAME_MAX), value, length: whole.length, truncated, redacted }
}

/** `input` is undefined when the hook did not say what the tool gets: then nothing can be complete. */
export function exactInput(input: Record<string, unknown> | undefined, scrub: Scrub): ExactInput {
  if (!input) return { fields: [], complete: false }
  const entries = Object.entries(input).filter(([, value]) => value !== undefined)
  const fields: ApprovalField[] = []
  let room = LIMITS.APPROVAL_FIELDS_TOTAL_MAX
  let complete = entries.length <= LIMITS.APPROVAL_FIELDS_MAX
  for (const [name, value] of entries.slice(0, LIMITS.APPROVAL_FIELDS_MAX)) {
    const field = describeField(name, value, room, scrub)
    room -= field.value.length
    if (field.truncated || field.redacted || field.name !== name) complete = false
    fields.push(field)
  }
  // With a part hidden the hash would only help to guess that part, and nobody can allow the request anyway.
  if (!complete) return { fields, complete }
  try {
    return { fields, complete, inputSha256: sha256Hex(canonicalJson(input)) }
  } catch {
    return { fields, complete }
  }
}
