import { OfficematesError } from '../shared/errors'
import { NAME_PATTERN } from '../shared/ids'
import { LIMITS } from '../shared/limits'

/** What agents and machines get when they join: a name nobody else has, and a desk. */

export const reservedNameText = (name: string): string =>
  `'${name}' is reserved because it reads like the person or the office itself. Pick another name.`

/** Appends -2, -3, ... (trimming the base so the result stays a valid name). */
export function uniqueName(desired: string, taken: (name: string) => boolean): string {
  if (!taken(desired)) return desired
  for (let i = 2; i < 10_000; i++) {
    const suffix = `-${i}`
    const base = desired.slice(0, LIMITS.NAME_MAX - suffix.length).replace(/[-._]+$/, '')
    const candidate = `${base || 'x'}${suffix}`
    if (NAME_PATTERN.test(candidate) && !taken(candidate)) return candidate
  }
  throw new OfficematesError('conflict', 'could not find a free name')
}

/** Smallest seat index not taken by any agent of a machine (desks stay reserved). */
export function freeSeat(usedSeats: readonly number[]): number {
  const used = new Set(usedSeats)
  let seat = 0
  while (used.has(seat)) seat++
  return seat
}
