// Scrubber rules for secrets that only their name gives away: password=..., "api_key": "...", DB_PASSWORD=...,
// `--token ...` and "the password is ...". How a rule has to be written is explained in scrub-rule.ts.

import { type Push, type Rule, WORD_DASH } from './scrub-rule'
import { keyKind, keyWords, looksRandom, valueLooksSecret } from './secret-shapes'

const KEYWORD_HINTS = ['pass', 'pwd', 'secret', 'token', 'key', 'auth', 'credential'] as const

const isIdentCode = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46
const UNQUOTED_STOP = new Set([' ', '\t', '\r', '\n', ',', ';', ')', '}', ']', '&', '"', "'", '`', '<', '>'])
/** After `key:` (YAML, JSON) a bare value may contain & ; ) — only `=` values (query strings, shell) stop there. */
const COLON_STOP = new Set([' ', '\t', '\r', '\n', ',', '}', ']', '"', "'", '`'])

/** True when only blanks (and an optional `export`) precede index `l` on its line. */
function atLineStart(text: string, l: number): boolean {
  let i = l
  while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--
  if (i < l && i >= 6 && text.slice(i - 6, i) === 'export') {
    i -= 6
    while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--
  }
  return i === 0 || text[i - 1] === '\n'
}

/** Judges the assignment to the key `text[l, r)`. Returns where the value it read ends, if it read one. */
function checkAssignment(text: string, l: number, r: number, push: Push): number | undefined {
  const key = text.slice(l, r)
  const before = l > 0 ? text[l - 1] : ''
  let p = r
  if (text[p] === '?') p++
  let keyQuoted = false
  if ((before === '"' || before === "'") && text[p] === before) {
    keyQuoted = true
    p++
  }
  while (text[p] === ' ' || text[p] === '\t') p++
  const op = text[p]
  if (op === ':') {
    p++
    if (text[p] === ':') return
    if (text[p] === '=') p++
  } else if (op === '=') {
    p++
    if (text[p] === '>') {
      // `'password' => '...'` (PHP/Ruby hashes) yes, `password => password.trim()` (arrow function) no
      if (!keyQuoted && before !== ':') return
      p++
    } else if (text[p] === '~') return
    else while (text[p] === '=') p++
  } else return
  while (text[p] === ' ' || text[p] === '\t') p++

  const envStyle = op === '=' && !keyQuoted && atLineStart(text, l) && /^[A-Z][A-Z0-9_]*$/.test(key)

  const kk = keyKind(keyWords(key), envStyle)
  if (!kk) return

  let vs = p
  let ve = p
  let quoted = false
  const q = text[p]
  if (q === '"' || q === "'" || q === '`') {
    let e = p + 1
    while (e < text.length && e - p < 2048) {
      const c = text[e]
      if (c === '\\') {
        e += 2
        continue
      }
      if (c === q || c === '\n') break
      e++
    }
    if (text[e] !== q) return
    if (q === '`' && text.slice(p, e).includes('${')) return
    vs = p + 1
    ve = e
    quoted = true
  } else if (envStyle) {
    let e = p
    while (e < text.length && e - p < 1024 && text[e] !== '\n' && text[e] !== '\r') {
      if (text[e] === '#' && (text[e - 1] === ' ' || text[e - 1] === '\t')) break
      e++
    }
    while (e > p && (text[e - 1] === ' ' || text[e - 1] === '\t')) e--
    ve = e
  } else {
    let e = p
    const stop = op === ':' ? COLON_STOP : UNQUOTED_STOP
    while (e < text.length && e - p < 1024 && !stop.has(text[e] ?? ' ')) e++
    ve = e
  }
  if (valueLooksSecret(text.slice(vs, ve), quoted, envStyle, kk.weak)) push(vs, ve, kk.kind)
  return ve
}

/** Judged keys inside one value. `password=password=...` would else read the same characters every time. */
const NESTED_MAX = 4

const ASSIGNMENTS: Rule = {
  name: 'assignment',
  hints: KEYWORD_HINTS,
  ci: true,
  find(text, lower, push) {
    const low = lower()
    const n = text.length
    for (const kw of KEYWORD_HINTS) {
      let keyEnd = -1
      let valueEnd = -1
      let nested = 0
      for (let at = low.indexOf(kw); at >= 0; at = low.indexOf(kw, at + kw.length)) {
        let r = at + kw.length
        while (r < n && r - at < 100 && isIdentCode(text.charCodeAt(r))) r++
        // The same word twice in one key (`keykeykey=`).
        if (r === keyEnd) continue
        keyEnd = r
        // Cheap test first: most keyword hits in code and prose are not followed by `:` or `=`.
        let p = r
        if (text.charCodeAt(p) === 63) p++ // ?
        const q = text.charCodeAt(p)
        if (q === 34 || q === 39) p++ // closing quote of a quoted key
        while (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9) p++
        const op = text.charCodeAt(p)
        if (op !== 58 && op !== 61) continue // : =
        let l = at
        while (l > 0 && at - l < 100 && isIdentCode(text.charCodeAt(l - 1))) l--
        // An identifier holding two keywords (auth_token) is checked twice; the second push is a no-op.
        nested = at < valueEnd ? nested + 1 : 0
        if (nested <= NESTED_MAX) valueEnd = Math.max(valueEnd, checkAssignment(text, l, r, push) ?? -1)
      }
    }
  },
}

/** `--password hunter2xyz`, `--api-key "..."` (space-separated CLI values; `=` forms are assignments). */
const CLI_FLAG: Rule = {
  name: 'cli-flag',
  hints: ['--'],
  find(text, _lower, push) {
    const re =
      /--(?:[a-z0-9]+-)*(password|passwd|pass|token|secret|api-key|apikey|access-key|private-key|client-secret|auth-token|access-token)[ \t]+(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"'-][^\s"']{3,}))/dg
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m.index > 0 && WORD_DASH.test(text[m.index - 1] ?? '')) continue
      const g = [2, 3, 4].find((n) => m?.[n] !== undefined)
      const ix = g === undefined ? undefined : m.indices?.[g]
      const value = g === undefined ? undefined : m[g]
      if (!ix || value === undefined) continue
      const kk = keyKind(keyWords(m[1] ?? ''), false)
      if (!kk || !valueLooksSecret(value, g !== 4, false, false)) continue
      push(ix[0], ix[1], kk.kind)
    }
  },
}

/**
 * Secrets written as prose: `the db password is X`, `pw: X`, `API key -> X`, `the password for prod is X`.
 * Only random-looking values count, so `the token is expired` stays.
 */
const PROSE_SECRET: Rule = {
  name: 'prose-secret',
  hints: ['pass', 'pw', 'secret', 'token', 'key', 'credential', 'pin'],
  ci: true,
  find(text, _lower, push) {
    const re =
      /\b(password|passwd|passphrase|passcode|pwd|pw|pin|secret|token|api[ _-]?key|access[ _-]?key|secret[ _-]?key|private[ _-]?key|client[ _-]?secret|credentials?)\b(?:[ \t]+(?:for|of|to|on)[ \t]+[\w.@:/-]{1,40}){0,2}[ \t]*(?:is|was|are|:|=|->|=>|→|-|—)[ \t]*(?:is[ \t]+|was[ \t]+)?(["'`]?)([^\s"'`]{8,200})/dgi
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const ix = m.indices?.[3]
      let value = m[3]
      if (!ix || value === undefined) continue
      value = value.replace(/[.,;:!?)\]}>]+$/, '')
      if (value.length < 8) continue
      if (!looksRandom(value) || !valueLooksSecret(value, m[2] !== '', false, false)) continue
      const kk = keyKind(keyWords((m[1] ?? '').replace(/\s+/g, '_')), false)
      const kind = kk?.kind ?? ((m[1] ?? '').toLowerCase().startsWith('p') ? 'password' : 'secret')
      push(ix[0], ix[0] + value.length, kind)
    }
  },
}

export const ASSIGNMENT_RULES: readonly Rule[] = [CLI_FLAG, ASSIGNMENTS, PROSE_SECRET]
