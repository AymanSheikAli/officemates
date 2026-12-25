// Reads the input of a tool call, whose fields have other names in Claude Code, Codex, Cursor, Gemini CLI and
// OpenCode. It returns plain values; what they mean is up to the caller.

import { SCRIPT_CONTENT_MAX } from '../limits'
import { scrub } from '../scrub'
import { shellQuote } from '../shell/words'
import { add } from '../state'
import type { State } from '../types'

/** mcp_tool hook substitution leaves `${tool_input.x}` when a field is missing; treat it as absent. */
const UNSUBSTITUTED = /^\$\{[A-Za-z0-9_.]+\}$/

export function str(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = input[k]
    if (typeof v === 'string' && v.trim() !== '' && !UNSUBSTITUTED.test(v.trim())) return v
  }
  return undefined
}

export function strList(input: Record<string, unknown>, ...keys: string[]): string[] {
  const out: string[] = []
  for (const k of keys) {
    const v = input[k]
    if (typeof v === 'string' && v.trim() !== '' && !UNSUBSTITUTED.test(v.trim())) out.push(v)
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x.trim()) out.push(x)
  }
  return out
}

export function commandText(input: Record<string, unknown>): string | undefined {
  const s = str(input, 'command', 'cmd', 'script')
  if (s !== undefined) return s
  // Codex-style argv arrays: ["bash", "-lc", "..."]
  const arr = input.command ?? input.cmd
  if (Array.isArray(arr) && arr.length > 0 && arr.every((x) => typeof x === 'string')) {
    return (arr as string[]).map(shellQuote).join(' ')
  }
  return undefined
}

export function flattenStrings(v: unknown, budget: number): string {
  const parts: string[] = []
  let size = 0
  const walk = (x: unknown, depth: number) => {
    if (size > budget || depth > 8) return
    if (typeof x === 'string') {
      parts.push(x)
      size += x.length
    } else if (Array.isArray(x)) for (const y of x) walk(y, depth + 1)
    else if (x && typeof x === 'object') for (const y of Object.values(x)) walk(y, depth + 1)
  }
  walk(v, 0)
  return parts.join('\n').slice(0, budget)
}

export function secretsInInput(text: string, what: string, st: State): void {
  const found = scrub(text.length > SCRIPT_CONTENT_MAX ? text.slice(0, SCRIPT_CONTENT_MAX) : text)
  if (found.count > 0) add(st, `${what} contains what looks like a secret (${found.kinds.join(', ')})`)
}
