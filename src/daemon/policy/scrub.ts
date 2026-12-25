// Secret scrubber for everything that leaves this machine: message text, artifact content, activity
// labels and status notes. Pure and synchronous, and linear in the length of the text (see scrub-rule.ts).
//
// Rules run in priority order (exact token formats first, keyword heuristics last) and only collect
// ranges; a range that overlaps one an earlier rule already claimed is dropped, so every secret is
// counted once and gets the most specific kind. The output is built in a single pass at the end.

import { ASSIGNMENT_RULES } from './assignment-rules'
import { CREDENTIAL_RULES, PEM_BLOCK } from './credential-rules'
import { findHiddenTokens, findSplitTokens } from './hidden-tokens'
import type { Push, Rule } from './scrub-rule'
import { TOKEN_RULES } from './token-formats'

export interface ScrubResult {
  text: string
  count: number
  /** Distinct kinds redacted, e.g. ['aws-access-key', 'jwt']. */
  kinds: string[]
}

/** In order of priority. */
export const RULES: readonly Rule[] = [PEM_BLOCK, ...TOKEN_RULES, ...CREDENTIAL_RULES, ...ASSIGNMENT_RULES]

/** Inline images are large random-looking blobs; nothing inside them is treated as a secret. */
function protectedRanges(text: string): [number, number][] {
  if (!text.includes('data:image/')) return []
  const out: [number, number][] = []
  const re = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi
  for (let m = re.exec(text); m; m = re.exec(text)) out.push([m.index, m.index + m[0].length])
  return out
}

/** ASCII-only lowercasing keeps indices aligned with the original text. */
function lowerAligned(text: string): string {
  const l = text.toLowerCase()
  return l.length === text.length ? l : text.replace(/[A-Z]+/g, (s) => s.toLowerCase())
}

interface Hit {
  start: number
  end: number
  kind: string
}

/**
 * The text the rules see: NFKC per code point (fullwidth and other look-alike letters become ASCII) with
 * Unicode format characters (zero-width joiners and spaces, bidi marks) removed. `start[i]`/`end[i]` map
 * each view character back to the original, so redactions cover exactly the original characters.
 */
interface View {
  text: string
  start: number[] | null
  end: number[] | null
}

const FORMAT_CHAR = /\p{Cf}/u
const NON_ASCII = /[\u0080-\uffff]/
/** Ligatures of whole words get this long. No part of a secret looks like one, and the view must not explode. */
const EXPANSION_MAX = 4

/** One non-ASCII character as the rules see it. */
function plain(ch: string): string {
  if (FORMAT_CHAR.test(ch)) return ''
  const n = ch.normalize('NFKC')
  return n.length > EXPANSION_MAX ? ch : n
}

/** Works per character: normalizing the text as a whole takes quadratic time on long runs of accents. */
function normalizedView(text: string): View {
  const same = { text, start: null, end: null }
  if (!NON_ASCII.test(text)) return same
  const seen = new Map<string, string>()
  let changed = false
  let out = ''
  const start: number[] = []
  const end: number[] = []
  let at = 0
  for (const ch of text) {
    let n = ch
    if (ch >= '\u0080') {
      n = seen.get(ch) ?? plain(ch)
      seen.set(ch, n)
      changed ||= n !== ch
    }
    for (let k = 0; k < n.length; k++) {
      start.push(at)
      end.push(at + ch.length)
    }
    out += n
    at += ch.length
  }
  return changed ? { text: out, start, end } : same
}

// ---------- engine ----------

/** Encoded text inside encoded text is read up to this depth. */
const DEPTH_MAX = 2

/** Collects redaction ranges over `text` (in its own coordinates). */
function scanText(text: string, depth = 0): Hit[] {
  if (text.length < 8) return []
  let lowerCache: string | undefined
  const lower = () => {
    lowerCache ??= lowerAligned(text)
    return lowerCache
  }
  const hits: Hit[] = []
  let taken: Uint8Array | undefined
  const take = (start: number, end: number) => {
    taken ??= new Uint8Array(text.length)
    taken.fill(1, start, end)
  }
  for (const [start, end] of protectedRanges(text)) take(start, end)
  const push: Push = (start, end, kind) => {
    if (end <= start) return
    if (taken) for (let i = start; i < end; i++) if (taken[i]) return
    take(start, end)
    hits.push({ start, end, kind })
  }
  // Split tokens first: a head that matches on its own would otherwise leave the tail behind.
  findSplitTokens(text, push)
  for (const rule of RULES) {
    if (rule.hints) {
      const hay = rule.ci ? lower() : text
      if (!rule.hints.some((h) => hay.includes(h))) continue
    }
    rule.find(text, lower, push)
  }
  const kindIn = (decoded: string) => scanText(decoded, depth + 1)[0]?.kind
  findHiddenTokens(text, push, depth < DEPTH_MAX ? kindIn : undefined)
  return hits
}

/** Replaces secrets with `[REDACTED:<kind>]`. Applied to everything that leaves the machine. */
export function scrub(text: string): ScrubResult {
  if (typeof text !== 'string' || text.length < 8) return { text, count: 0, kinds: [] }
  const view = normalizedView(text)
  const found = scanText(view.text)
  if (found.length === 0) return { text, count: 0, kinds: [] }
  const hits = view.start
    ? found.map((h) => ({
        start: view.start?.[h.start] ?? 0,
        end: view.end?.[h.end - 1] ?? text.length,
        kind: h.kind,
      }))
    : found
  hits.sort((a, b) => a.start - b.start)
  let out = ''
  let pos = 0
  for (const h of hits) {
    if (h.start < pos) {
      // Two view ranges that map onto the same original characters: extend the previous redaction.
      pos = Math.max(pos, h.end)
      continue
    }
    out += `${text.slice(pos, h.start)}[REDACTED:${h.kind}]`
    pos = h.end
  }
  out += text.slice(pos)
  return { text: out, count: hits.length, kinds: [...new Set(hits.map((h) => h.kind))].sort() }
}
