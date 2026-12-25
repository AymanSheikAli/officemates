// Tokens that are not written in one piece: split by blanks or newlines, encoded, or reversed.

import { type Push, WORD_DASH } from './scrub-rule'
import { DISTINCT_STARTS, tokenAtStart } from './token-formats'

const REVERSED_STARTS = DISTINCT_STARTS.map((x) => [...x].reverse().join(''))

const TOKEN_CHAR = /[A-Za-z0-9_+/=.-]/
/** A gap inside a token: up to three blanks or newlines, or a literal `\n` from JSON text. */
const GAP = /^(?:[ \t\r\n]|\\[nrt]){1,3}/
/** Longer than any token, so nothing is joined to it. */
const JOINED_MAX = 300

/** Where a token with this start may begin. */
function* startsIn(text: string, start: string): Generator<number> {
  for (let at = text.indexOf(start); at >= 0; at = text.indexOf(start, at + start.length)) {
    if (at === 0 || !WORD_DASH.test(text[at - 1] ?? '')) yield at
  }
}

/** The end of the token characters from `from`, at most `limit`. */
function tokenCharsEnd(text: string, from: number, limit: number): number {
  let end = from
  while (end < limit && TOKEN_CHAR.test(text[end] ?? '')) end++
  return end
}

/**
 * Tokens split by blanks or newlines (`sk-ant-api03-\nQx7...`, `AKIA IOSF ODNN 7EXA MPLE`): starting at a
 * known start, joins following chunks while they look like token material (no lowercase-only words).
 */
export function findSplitTokens(text: string, push: Push): void {
  for (const start of DISTINCT_STARTS) {
    const starts = [...startsIn(text, start)]
    // A token ends before the next one begins, which also keeps every character from being read twice.
    for (const [i, at] of starts.entries()) joinSplitToken(text, at, starts[i + 1] ?? text.length, push)
  }
}

function joinSplitToken(text: string, at: number, limit: number, push: Push): void {
  let pos = tokenCharsEnd(text, at, limit)
  let joined = text.slice(at, pos)
  /** After each chunk: how long the token is so far, and where it ends in the text. */
  const parts = [{ length: joined.length, end: pos }]
  for (let n = 0; n < 10 && joined.length < JOINED_MAX; n++) {
    const gap = GAP.exec(text.slice(pos, Math.min(pos + 6, limit)))
    if (!gap) break
    const from = pos + gap[0].length
    pos = tokenCharsEnd(text, from, limit)
    const chunk = text.slice(from, pos)
    if (chunk.length < 2 || !/[0-9A-Z]/.test(chunk)) break
    joined += chunk
    parts.push({ length: joined.length, end: pos })
  }
  // The longest join a token format matches exactly, as long as it needed at least one chunk.
  for (const part of parts.slice(1).reverse()) {
    const token = tokenAtStart(joined.slice(0, part.length))
    if (token?.end !== part.length) continue
    push(at, part.end, token.kind)
    return
  }
}

const MAX_RUN = 16_384
const PRINTABLE = (b: number) => (b >= 0x20 && b < 0x7f) || b === 0x09 || b === 0x0a || b === 0x0d

/** Decoded bytes that read as text (at least 90% printable ASCII), else undefined. */
function asText(bytes: Buffer): string | undefined {
  if (bytes.length < 16) return undefined
  let ok = 0
  for (const b of bytes) if (PRINTABLE(b)) ok++
  return ok / bytes.length >= 0.9 ? bytes.toString('latin1') : undefined
}

/**
 * base64/hex runs of 32+ characters and reversed tokens. `kindIn` names the first secret in decoded text;
 * without it nothing is decoded.
 */
export function findHiddenTokens(
  text: string,
  push: Push,
  kindIn?: (decoded: string) => string | undefined,
): void {
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{32,}={0,2}/g)) {
    const run = m[0]
    if (run.length > MAX_RUN) continue
    const start = m.index
    let decoded: string | undefined
    if (/^[0-9a-fA-F]+$/.test(run)) {
      if (run.length % 2 === 0) decoded = asText(Buffer.from(run, 'hex'))
    } else if (/[A-Z]/.test(run) && /[a-z]/.test(run)) {
      decoded = asText(Buffer.from(run.replace(/-/g, '+').replace(/_/g, '/'), 'base64'))
    }
    const inner = decoded === undefined ? undefined : kindIn?.(decoded)
    if (inner !== undefined) {
      const how = /^[0-9a-fA-F]+$/.test(run) ? 'hex' : 'base64'
      push(start, start + run.length, `${inner}-${how}`)
      continue
    }
    // A token written backwards: the run ends with a reversed prefix.
    if (REVERSED_STARTS.some((r) => run.endsWith(r) || run.slice(0, -2).endsWith(r))) {
      const rev = [...run].reverse().join('')
      const hit = tokenAtStart(rev)
      if (hit && hit.end >= rev.length - 2) push(start, start + run.length, `${hit.kind}-reversed`)
    }
  }
}
