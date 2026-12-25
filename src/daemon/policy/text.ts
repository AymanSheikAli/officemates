// Small helpers for word lists, tables and the text of reasons. Nothing here knows about commands or files, and
// nothing here decides anything.

import { scrub } from './scrub'

/** Set of whitespace-separated words (keeps long word lists compact). */
export const wordSet = (words: string): Set<string> => new Set(words.trim().split(/\s+/))

export const setOf = (...xs: string[]) => new Set(xs)

/** Table lookup by a name from the command line: `constructor` and the like are no entries. */
export const own = <T>(table: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined

/** Words of a tool or script name: get_issue, contactsSearch, list-and-delete. */
export function nameWords(name: string): string[] {
  return name
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
    .filter(Boolean)
    .map((w) => w.toLowerCase())
}

export function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** Raw command text for a reason: scrubbed before clipping, so a token cut in half cannot slip through. */
export const snippet = (s: string, max: number) => clip(scrub(s).text, max)

export function clipMiddle(s: string, max: number): string {
  if (s.length <= max) return s
  const half = Math.floor((max - 1) / 2)
  return `${s.slice(0, half)}…${s.slice(s.length - (max - 1 - half))}`
}
