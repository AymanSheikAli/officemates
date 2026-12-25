// Brace expansion ({a,b}, {1..9}) and plain zsh groups (.en(v|w)): the words that one written word stands for.
// It works on the parsed pieces, before variables are filled in.

import { MAX_BRACE_WORDS } from '../limits'
import type { Piece, RawWord } from './syntax'

/** One unquoted character, or a piece that brace expansion moves around whole. */
type BraceUnit = string | Piece

/** `{a..e}`, `{1..9..2}`, `{01..12}`: the words of a brace sequence, or undefined when it is plain text. */
function braceSequence(body: string): string[] | undefined {
  const m = /^(?:(-?\d{1,9})\.\.(-?\d{1,9})|(.)\.\.(.))(?:\.\.(-?\d{1,9}))?$/s.exec(body)
  if (!m) return undefined
  const letters = m[3] !== undefined
  const from = letters ? (m[3] ?? '').charCodeAt(0) : Number(m[1])
  const to = letters ? (m[4] ?? '').charCodeAt(0) : Number(m[2])
  const step = Math.max(1, Math.abs(Number(m[5] ?? 1)))
  const pad = !letters && /^-?0\d/.test(`${m[1]}`) ? (m[1] ?? '').length : 0
  const out: string[] = []
  for (let v = from; from <= to ? v <= to : v >= to; v += from <= to ? step : -step) {
    out.push(letters ? String.fromCharCode(v) : String(v).padStart(pad, '0'))
    // More numbers of a long range tell nothing new about the word; letters may still spell something.
    if (!letters && out.length >= MAX_BRACE_WORDS / 4) break
  }
  return out
}

/** Index of the unquoted `}` closing the brace at `open`, with the top-level commas between them. */
function braceSpan(units: BraceUnit[], open: number): { close: number; commas: number[] } | undefined {
  let depth = 0
  const commas: number[] = []
  for (let j = open; j < units.length; j++) {
    const u = units[j]
    if (u === '{') depth++
    else if (u === ',' && depth === 1) commas.push(j)
    else if (u === '}' && --depth === 0) return { close: j, commas }
  }
  return undefined
}

/**
 * Brace expansion of a word as bash and zsh do it, also when parts of the list are quoted or hold
 * variables: {a,"b"}c, {a..c}, {x,{y,z}}. Returns null when it gives too many words to follow.
 */
function expandBraces(units: BraceUnit[], budget: { left: number }): BraceUnit[][] | null {
  for (let i = 0; i < units.length; i++) {
    if (units[i] !== '{') continue
    if (--budget.left < 0) return null
    const span = braceSpan(units, i)
    if (!span) return [units] // no closing brace: the rest is plain text
    const { close, commas } = span
    const body = units.slice(i + 1, close)
    let parts: BraceUnit[][]
    if (commas.length) {
      const cuts = [i, ...commas, close]
      parts = cuts.slice(1).map((end, k) => units.slice((cuts[k] ?? 0) + 1, end))
    } else {
      const text = body.map((u) => (typeof u === 'string' ? u : u.k === 'lit' ? u.s : '$')).join('')
      const sequence = braceSequence(text)
      // zsh also expands variables used as the ends of a sequence.
      if (body.some((u) => typeof u !== 'string') && /\.\./.test(text)) return null
      if (!sequence) continue
      parts = sequence.map((s) => [...s])
    }
    const tails = expandBraces(units.slice(close + 1), budget)
    if (!tails) return null
    const out: BraceUnit[][] = []
    for (const part of parts) {
      const inner = expandBraces(part, budget)
      if (!inner || out.length + inner.length * tails.length > MAX_BRACE_WORDS) return null
      for (const p of inner) for (const t of tails) out.push([...units.slice(0, i), ...p, ...t])
    }
    return out
  }
  return [units]
}

/** zsh groups made of plain text: `.en(v)`, `(a|b)`. Other bodies are reported by analyzeNested. */
export const PLAIN_GLOB_GROUP = /^[\w.|*?/-]*$/

/** The words a word stands for after brace expansion. `unknown`: too many to follow, so not all are listed. */
export function braceVariants(w: RawWord): { words: RawWord[]; unknown: boolean } {
  const braces = w.pieces.some((p) => p.k === 'lit' && !p.q && p.s.includes('{'))
  const groups = w.pieces.some((p) => p.k === 'glob')
  if (!braces && !groups) return { words: [w], unknown: false }
  const units = w.pieces.flatMap((p): BraceUnit[] => {
    if (p.k === 'lit' && !p.q) return [...p.s]
    if (p.k !== 'glob' || !PLAIN_GLOB_GROUP.test(p.body)) return [p]
    // .en(v|w) names .env and .enw
    return ['{', ...p.body.split('|').flatMap((x) => [...x, ',']), '}']
  })
  const variants = expandBraces(units, { left: 256 })
  if (!variants) return { words: [w], unknown: true }
  return { words: variants.map((v) => ({ pieces: joinUnits(v), raw: w.raw })), unknown: false }
}

function joinUnits(units: BraceUnit[]): Piece[] {
  const out: Piece[] = []
  for (const u of units) {
    const last = out[out.length - 1]
    if (typeof u !== 'string') out.push(u)
    else if (last?.k === 'lit' && !last.q) last.s += u
    else out.push({ k: 'lit', s: u, q: false })
  }
  return out
}
