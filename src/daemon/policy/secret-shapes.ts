// Shared judgements about secret-looking values and key names, used by the scrubber (scrub.ts) and the
// command-line analysis behind activity labels (command-secrets.ts). Pure and synchronous.

/** Set of whitespace-separated words (keeps long word lists compact). */
export const wordSet = (words: string): Set<string> => new Set(words.trim().split(/\s+/))

const counts = new Uint32Array(128)

export function shannonEntropy(s: string): number {
  if (!s) return 0
  let other: Map<number, number> | undefined
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 128) counts[c] = (counts[c] ?? 0) + 1
    else {
      other ??= new Map()
      other.set(c, (other.get(c) ?? 0) + 1)
    }
  }
  let h = 0
  const add = (n: number) => {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 128 && counts[c]) {
      add(counts[c] ?? 0)
      counts[c] = 0
    }
  }
  if (other) for (const n of other.values()) add(n)
  return h
}

export const hasDigit = (s: string) => /\d/.test(s)
export const hasUpper = (s: string) => /[A-Z]/.test(s)
export const hasLower = (s: string) => /[a-z]/.test(s)

/** Machine-made strings mix digits or letter cases; identifiers and prose rarely do both. */
export function looksRandom(s: string, minEntropy = 3): boolean {
  return (hasDigit(s) || (hasUpper(s) && hasLower(s))) && shannonEntropy(s) >= minEntropy
}

const PLACEHOLDER_WORDS = wordSet(`
  password passwd pass pw pwd secret token apikey api_key api-key key value test testing tests demo
  sample example fake mock dummy null nil none undefined true false yes no on off string str number int
  required optional empty default hidden unset changeme foo bar baz foobar qwerty letmein admin root
  guest user username abc abc123 123456 12345678 password1 password123 secret123 test123 test1234
  hunter2 s3cr3t p@ssw0rd passw0rd pa55word
`)

export function isPlaceholder(value: string): boolean {
  const s = value.trim().toLowerCase()
  if (PLACEHOLDER_WORDS.has(s)) return true
  if (/^(?:x+|\*+|\.{3,}|-+|_+|#+|0+|•+)$/.test(s)) return true
  if (/^<.*>$/.test(s) || /^\{.*\}$/.test(s) || /^\[.*\]$/.test(s) || /^%.*%$/.test(s)) return true
  // The braces are excluded inside as well, or a value full of `${` would take quadratic time.
  if (/<[a-z0-9 _.-]+>|\$\{[^{}]*\}|\{\{[^{}]*\}\}/.test(s)) return true
  return /example|placeholder|your[_-]|changeme|change[_-]me|replace[_-]?me|dummy|xxxx|\*\*\*|redacted|insert[_-]|todo/.test(
    s,
  )
}

/** References to other values ($VAR, ${...}, {{ secrets.X }}, %(name)s) are not secrets themselves. */
export function isReference(v: string): boolean {
  return /^\$[A-Za-z_{(]/.test(v) || /^(?:\$\{\{|\{\{|%\(|<%|#\{|@\{)/.test(v)
}

export const tokenNotPlaceholder = (v: string) => !isPlaceholder(v) && !isReference(v)

// ---------- key names ----------

export const PASSWORD_WORDS = new Set(['password', 'passwd', 'pwd', 'pass', 'passphrase', 'passcode', 'pw'])
const KEY_QUALIFIERS = wordSet(`
  api access private secret signing encryption master client license auth session app consumer service
  admin deploy webhook hmac jwt account storage subscription
`)
/** A key ending in one of these words names metadata about a secret, not the secret itself. */
const META_WORDS = wordSet(`
  url uri urls endpoint path file filename dir directory name type kind id ids length len count expiry
  expires expiration exp ttl lifetime header param prefix suffix env var variable ref policy mode format
  limit size timeout version provider scope scopes issuer audience prompt label hint placeholder message
  msg error errors description desc title text help rule rules regex pattern validator validation
  required enabled disabled enable disable strength min max location host port method algorithm alg flag
  flags store storage manager class module handler callback helper schema model input field fields
  column table attribute attr tag tags status state source target index list at date time timestamp
  created updated used last valid check verify verified sent
`)
/** English words that end in "pass" without naming a password. */
const NOT_PASS = wordSet('bypass compass encompass surpass overpass underpass trespass')

/** Lowercase words of an identifier: DB_PASSWORD, apiKey, x-api-key, APIKey, client.secret. */
export function keyWords(key: string): string[] {
  const out: string[] = []
  let cur = ''
  const flush = () => {
    if (cur) out.push(cur.toLowerCase())
    cur = ''
  }
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i)
    const upper = c >= 65 && c <= 90
    const alnum = upper || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)
    if (!alnum) {
      flush()
      continue
    }
    if (upper && cur) {
      const prev = key.charCodeAt(i - 1)
      const next = key.charCodeAt(i + 1)
      const prevLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57)
      const prevUpper = prev >= 65 && prev <= 90
      if (prevLowerOrDigit || (prevUpper && next >= 97 && next <= 122)) flush()
    }
    cur += key[i]
  }
  flush()
  return out
}

export interface KeyKind {
  kind: string
  /** Weak keys (`*_KEY`, `auth`) need a random-looking value even in .env files. */
  weak: boolean
}

/**
 * A credential word glued to a prefix without a separator: PGPASSWORD, DBPASS, ACCESSTOKEN, GITHUBTOKEN,
 * CLIENTSECRET, STRIPEAPIKEY. Only suffixes count, so `tokenizer` and `passwordless` stay names.
 */
function gluedKind(w: string): KeyKind | null {
  if (w.length < 5) return null
  if (/(?:password|passwd|passphrase|passcode|pwd)$/.test(w)) return { kind: 'password', weak: false }
  if (w.endsWith('pass') && !NOT_PASS.has(w)) return { kind: 'password', weak: false }
  if (w.endsWith('token')) return { kind: 'token', weak: false }
  if (w.endsWith('secret')) return { kind: 'secret', weak: false }
  if (w.endsWith('privatekey')) return { kind: 'private-key', weak: false }
  if (
    /(?:apikey|accesskey|secretkey|authkey|signingkey|masterkey|encryptionkey|clientkey|appkey|servicekey|adminkey|deploykey|licensekey)$/.test(
      w,
    )
  )
    return { kind: 'api-key', weak: false }
  return null
}

export function keyKind(words: string[], envStyle: boolean): KeyKind | null {
  const last = words[words.length - 1]
  if (!last || META_WORDS.has(last)) return null
  if (words.includes('public') || words.includes('publishable')) return null
  if (words.some((w) => PASSWORD_WORDS.has(w))) return { kind: 'password', weak: false }
  if (words.includes('token') || words.includes('bearer')) return { kind: 'token', weak: false }
  for (let i = 1; i < words.length; i++) {
    if (words[i] === 'key' && KEY_QUALIFIERS.has(words[i - 1] ?? '')) {
      return { kind: words[i - 1] === 'private' ? 'private-key' : 'api-key', weak: false }
    }
  }
  if (words.some((w) => w === 'apikey' || w === 'accesskey' || w === 'secretkey' || w === 'privatekey')) {
    return { kind: 'api-key', weak: false }
  }
  if (words.some((w) => w === 'secret' || w === 'secrets' || w === 'credential' || w === 'credentials')) {
    return { kind: 'secret', weak: false }
  }
  if (words.includes('auth') || words.includes('authorization')) return { kind: 'secret', weak: true }
  for (const w of words) {
    const glued = gluedKind(w)
    if (glued) return glued
  }
  if (envStyle && last === 'key') return { kind: 'api-key', weak: true }
  return null
}

export function valueLooksSecret(raw: string, quoted: boolean, envStyle: boolean, weak: boolean): boolean {
  const v = raw.trim()
  if (v.length < 4 || v.startsWith('[REDACTED')) return false
  if (!envStyle && v.length < 8) return false
  const core = /^[bt]/i.test(v) ? v.replace(/^(?:bearer|basic|token|bot)\s+/i, '') : v
  if (isPlaceholder(core) || isReference(core)) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false
  if (/^(?:~|\.{1,2})?\//.test(v) && !/\s/.test(v)) return false
  if (/^\d{1,7}$/.test(v)) return false
  if (!quoted) {
    if (/[()[\]]/.test(v) || /^[{]/.test(v)) return false
    if (/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(v) && !hasDigit(v)) return false
  }
  if (quoted && / .* /.test(v) && /^[A-Za-z ,.'!?:-]+$/.test(v)) return false
  if (envStyle && !weak) return true
  if (envStyle) return v.length >= 12 && shannonEntropy(v) >= 3
  return v.length >= 8 && (shannonEntropy(v) >= 3 || v.length >= 20)
}

/** True when a key name (a flag, a config key, an assignment) names a credential. */
export function isSecretName(name: string): boolean {
  return keyKind(keyWords(name), false) !== null
}
