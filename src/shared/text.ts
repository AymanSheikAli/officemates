// Free text crossing the hub. Control characters and unpaired surrogates cost six bytes each once
// JSON-encoded and render as nothing useful, so the hub refuses them in what machines send, and machines
// clean their own text before they send it.

const TAB = 0x09
const LF = 0x0a
const CR = 0x0d

function isControl(c: number): boolean {
  return c < 0x20 || (c >= 0x7f && c <= 0x9f)
}

/** No C0/C1 control characters (tab and newline allowed only when multiline) and no unpaired surrogates. */
export function isCleanText(s: string, multiline = false): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (isControl(c)) {
      if (multiline && (c === TAB || c === LF)) continue
      return false
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++
        continue
      }
      return false
    }
    if (c >= 0xdc00 && c <= 0xdfff) return false
  }
  return true
}

/**
 * The closest clean text: CRLF and CR become LF (multiline) or a space, other control characters are
 * dropped (tabs become spaces on one line), unpaired surrogates become U+FFFD.
 */
export function cleanText(s: string, multiline = false): string {
  if (isCleanText(s, multiline)) return s
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (isControl(c)) {
      if (c === CR) {
        if (s.charCodeAt(i + 1) === LF) continue
        out += multiline ? '\n' : ' '
      } else if (c === LF || c === TAB) {
        out += multiline ? s.charAt(i) : ' '
      }
      continue
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s.slice(i, i + 2)
        i++
      } else out += '\ufffd'
      continue
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      out += '\ufffd'
      continue
    }
    out += s.charAt(i)
  }
  return out
}

/** cleanText for a single-line field, cut to `max` without splitting a surrogate pair. */
export function cleanLine(s: string, max: number): string {
  return cut(cleanText(s, false), max)
}

export function cleanMultiline(s: string, max: number): string {
  return cut(cleanText(s, true), max)
}

/** At most `max` characters, without splitting a surrogate pair. */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s
  const code = s.charCodeAt(max - 1)
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

export const CLEAN_TEXT_MESSAGE = 'control characters and unpaired surrogates are not allowed'
