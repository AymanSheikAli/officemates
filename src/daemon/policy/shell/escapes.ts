// Backslash escapes as the shell, echo -e and printf decode them, so that text written as \x72m is read as rm.
// Which text holds escapes is up to the caller.

const ANSI_SIMPLE: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
}

/** Decodes $'..' / echo -e / printf escapes (\xHH, \NNN octal, \uHHHH, \n, ...). */
export function decodeEscapes(s: string, octalNeedsZero = false): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
    if (c !== '\\' || i + 1 >= s.length) {
      out += c
      continue
    }
    const n = s[i + 1] ?? ''
    if (n in ANSI_SIMPLE) {
      out += ANSI_SIMPLE[n]
      i++
    } else if (n === 'x') {
      const m = /^[0-9A-Fa-f]{1,2}/.exec(s.slice(i + 2))
      if (m) {
        out += String.fromCharCode(Number.parseInt(m[0], 16))
        i += 1 + m[0].length
      } else out += c
    } else if (n === 'u' || n === 'U') {
      const m = (n === 'u' ? /^[0-9A-Fa-f]{1,4}/ : /^[0-9A-Fa-f]{1,8}/).exec(s.slice(i + 2))
      if (m) {
        out += String.fromCodePoint(Math.min(Number.parseInt(m[0], 16), 0x10ffff))
        i += 1 + m[0].length
      } else out += c
    } else if (/[0-7]/.test(n)) {
      const m = (octalNeedsZero ? /^0[0-7]{0,3}/ : /^[0-7]{1,3}/).exec(s.slice(i + 1))
      if (m) {
        out += String.fromCharCode(Number.parseInt(m[0], 8) & 0xff)
        i += m[0].length
      } else out += c
    } else if (n === 'c' && i + 2 < s.length) {
      out += String.fromCharCode((s.charCodeAt(i + 2) ?? 0) & 0x1f)
      i += 2
    } else out += c
  }
  return out
}
