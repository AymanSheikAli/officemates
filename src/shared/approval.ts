// What a permission request would do, as the office shows it. The browser draws it and the hub enforces the rule
// behind it: nobody can allow something that the office does not have completely and exactly.

import type { Approval, ApprovalField } from './protocol'

/** Machines before 0.2 send the tool input as one piece of JSON, and cut it here without saying so. */
const DETAIL_MAX = 4000
const REDACTED = /\[REDACTED:/

type Request = Pick<Approval, 'detail' | 'fields' | 'complete'>

function fromDetail(detail: string): ApprovalField[] {
  if (!detail.trim()) return []
  const field = (name: string, value: string): ApprovalField => ({
    name,
    value,
    length: value.length,
    truncated: detail.length >= DETAIL_MAX,
    redacted: REDACTED.test(value),
  })
  try {
    const input: unknown = JSON.parse(detail)
    if (typeof input === 'object' && input !== null && !Array.isArray(input))
      return Object.entries(input).map(([name, v]) =>
        field(name, typeof v === 'string' ? v : JSON.stringify(v, null, 2)),
      )
  } catch {
    // It was cut in the middle, or was never JSON.
  }
  return [field('input', detail)]
}

export function requestFields(r: Request): readonly ApprovalField[] {
  return r.fields ?? fromDetail(r.detail)
}

/** Whether every field is there, whole and with nothing taken out. */
export function showsEverything(r: Request): boolean {
  if (r.complete === false) return false
  const fields = requestFields(r)
  // No fields: only the machine can say that the tool takes no input. Otherwise the input is unknown.
  if (fields.length === 0) return r.fields !== undefined && r.complete === true
  return fields.every((f) => !f.truncated && !f.redacted)
}
