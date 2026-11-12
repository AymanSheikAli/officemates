// Secret scrubber for everything that leaves this machine: message text, artifact content, activity
// labels and status notes. Pure and synchronous.
//
// Rules run in priority order (exact token formats first, keyword heuristics last) and only collect
// ranges; a range that overlaps one an earlier rule already claimed is dropped, so every secret is
// counted once and gets the most specific kind. The output is built in a single pass at the end.

export interface ScrubResult {
  text: string
  count: number
  /** Distinct kinds redacted, e.g. ['aws-access-key', 'jwt']. */
  kinds: string[]
}

type Push = (start: number, end: number, kind: string) => void

/** Set of whitespace-separated words (keeps long word lists compact). */
const wordSet = (words: string): Set<string> => new Set(words.trim().split(/\s+/))

interface Rule {
  /** Literal substrings of which at least one must occur for the rule to run (cheap pre-filter). */
  hints?: readonly string[]
  /** Hints are lowercase and checked against the lowercased text. */
  ci?: boolean
  find: (text: string, lower: () => string, push: Push) => void
}

// ---------- value heuristics ----------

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

const hasDigit = (s: string) => /\d/.test(s)
const hasUpper = (s: string) => /[A-Z]/.test(s)
const hasLower = (s: string) => /[a-z]/.test(s)

/** Machine-made strings mix digits or letter cases; identifiers and prose rarely do both. */
function looksRandom(s: string, minEntropy = 3): boolean {
  return (hasDigit(s) || (hasUpper(s) && hasLower(s))) && shannonEntropy(s) >= minEntropy
}

const PLACEHOLDER_WORDS = wordSet(`
  password passwd pass pw pwd secret token apikey api_key api-key key value test testing tests demo
  sample example fake mock dummy null nil none undefined true false yes no on off string str number int
  required optional empty default hidden unset changeme foo bar baz foobar qwerty letmein admin root
  guest user username abc abc123 123456 12345678 password1 password123 secret123 test123 test1234
  hunter2 s3cr3t p@ssw0rd passw0rd pa55word
`)

function isPlaceholder(value: string): boolean {
  const s = value.trim().toLowerCase()
  if (PLACEHOLDER_WORDS.has(s)) return true
  if (/^(?:x+|\*+|\.{3,}|-+|_+|#+|0+|•+)$/.test(s)) return true
  if (/^<.*>$/.test(s) || /^\{.*\}$/.test(s) || /^\[.*\]$/.test(s) || /^%.*%$/.test(s)) return true
  if (/<[a-z0-9 _.-]+>|\$\{[^}]*\}|\{\{[^}]*\}\}/.test(s)) return true
  return /example|placeholder|your[_-]|changeme|change[_-]me|replace[_-]?me|dummy|xxxx|\*\*\*|redacted|insert[_-]|todo/.test(
    s,
  )
}

/** References to other values ($VAR, ${...}, {{ secrets.X }}, %(name)s) are not secrets themselves. */
function isReference(v: string): boolean {
  return /^\$[A-Za-z_{(]/.test(v) || /^(?:\$\{\{|\{\{|%\(|<%|#\{|@\{)/.test(v)
}

// ---------- rule helpers ----------

interface RxOptions {
  hints?: readonly string[]
  ci?: boolean
  /** Redact only this capture group (needs the `d` flag on the regex). */
  group?: number
  /**
   * The character just before the match must not be one of these. Checked in code instead of a
   * leading regex lookbehind, which would be evaluated at every position and defeat V8's fast scan.
   */
  notAfter?: RegExp
  ok?: (value: string, m: RegExpExecArray, text: string) => boolean
}

function rx(kind: string, re: RegExp, opts: RxOptions = {}): Rule {
  return {
    hints: opts.hints,
    ci: opts.ci,
    find(text, _lower, push) {
      re.lastIndex = 0
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (m[0].length === 0) re.lastIndex++
        if (opts.notAfter && m.index > 0 && opts.notAfter.test(text[m.index - 1] ?? '')) continue
        let start = m.index
        let end = m.index + m[0].length
        let value = m[0]
        if (opts.group !== undefined) {
          const ix = m.indices?.[opts.group]
          if (!ix) continue
          start = ix[0]
          end = ix[1]
          value = m[opts.group] ?? ''
        }
        if (opts.ok && !opts.ok(value, m, text)) continue
        push(start, end, kind)
      }
    },
  }
}

const tokenNotPlaceholder = (v: string) => !isPlaceholder(v) && !isReference(v)

// Boundary classes for `notAfter`.
const WORD_DASH = /[A-Za-z0-9_-]/
const WORD = /[A-Za-z0-9_]/
const B64_CHAR = /[A-Za-z0-9+/_-]/

// ---------- 1. private key blocks ----------

const PEM_BLOCK = rx(
  'private-key',
  /-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,20000}?-----END[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?:(?:\s|\\[nr])+(?:[A-Za-z0-9+/=]{16,}|[A-Za-z-]+:[^\r\n]*))*)/g,
  { hints: ['PRIVATE KEY'] },
)

// ---------- 2. exact token formats ----------

/** Real OpenAI-style keys are random; kebab-case identifiers such as `sk-progress-bar-2` are not. */
function openAiTail(_v: string, m: RegExpExecArray): boolean {
  const tail = m[1] ?? ''
  if (!hasDigit(tail) || !/[A-Za-z]/.test(tail)) return false
  if (/[-_]/.test(tail) && tail.split(/[-_]+/).every((seg) => /^(?:[a-z]+|\d+)$/.test(seg))) return false
  return shannonEntropy(tail) >= 3.3
}

/** Telegram tokens follow `bot` in API URLs (api.telegram.org/bot123:AA...) or stand alone. */
function telegramToken(_v: string, m: RegExpExecArray, text: string): boolean {
  const prev = m.index > 0 ? (text[m.index - 1] ?? '') : ''
  const standalone = !prev || !/[0-9A-Za-z]/.test(prev) || text.slice(m.index - 3, m.index) === 'bot'
  return standalone && hasUpper(m[1] ?? '') && hasLower(m[1] ?? '')
}

const TOKEN_RULES: Rule[] = [
  rx('anthropic-key', /sk-ant-[A-Za-z0-9_-]{20,}/g, { hints: ['sk-ant-'], notAfter: WORD_DASH }),
  rx('openai-key', /sk-(?:proj-|svcacct-|admin-)?([A-Za-z0-9_-]{20,})/g, {
    hints: ['sk-'],
    notAfter: WORD_DASH,
    ok: openAiTail,
  }),
  rx('aws-access-key', /(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![A-Za-z0-9+/])/g, {
    notAfter: /[A-Za-z0-9+/]/,
  }),
  rx('github-token', /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}/g, { notAfter: WORD }),
  rx('gitlab-token', /gl(?:pat|dt|rt|ptt|cbt|oas|soat|imt|ffct|agent)-[A-Za-z0-9_-]{20,}/g, {
    notAfter: WORD_DASH,
  }),
  rx('slack-token', /xox[abprseo]-[A-Za-z0-9-]{10,}/g, { hints: ['xox'], notAfter: WORD_DASH }),
  rx('slack-webhook', /hooks\.slack\.com\/(?:services|workflows|triggers)\/([A-Za-z0-9/_-]{20,})/dg, {
    hints: ['hooks.slack.com'],
    group: 1,
  }),
  rx('stripe-key', /[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, { notAfter: WORD }),
  rx('stripe-webhook-secret', /whsec_[A-Za-z0-9+/=]{24,}/g, { hints: ['whsec_'], notAfter: WORD }),
  rx('google-api-key', /AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, { hints: ['AIza'], notAfter: B64_CHAR }),
  rx('google-oauth-secret', /GOCSPX-[A-Za-z0-9_-]{28}/g, { hints: ['GOCSPX-'], notAfter: WORD_DASH }),
  rx('google-oauth-token', /ya29\.[0-9A-Za-z_-]{20,}/g, { hints: ['ya29.'], notAfter: /[A-Za-z0-9_.-]/ }),
  rx('sendgrid-key', /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, { hints: ['SG.'], notAfter: WORD_DASH }),
  rx('npm-token', /npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g, { hints: ['npm_'], notAfter: WORD }),
  rx('huggingface-token', /hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])/g, {
    hints: ['hf_'],
    notAfter: WORD,
    ok: (v) => looksRandom(v.slice(3), 3.5),
  }),
  rx('telegram-bot-token', /\d{8,10}:([A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g, { ok: telegramToken }),
  rx(
    'jwt',
    /eyJ[A-Za-z0-9_-]{8,}\.(?:eyJ[A-Za-z0-9_-]{8,}\.(?:[A-Za-z0-9_-]{8,})?|[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
    { hints: ['eyJ'], notAfter: B64_CHAR },
  ),
  rx('azure-storage-key', /AccountKey=([A-Za-z0-9+/]{40,}={0,2})/dg, { hints: ['AccountKey='], group: 1 }),
  rx(
    'discord-token',
    /[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}(?![A-Za-z0-9_.-])/g,
    {
      notAfter: WORD_DASH,
      ok: (v) => hasDigit(v) && hasUpper(v) && hasLower(v),
    },
  ),
  rx('shopify-token', /shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}(?![A-Za-z0-9])/g, {
    hints: ['shp'],
    notAfter: WORD,
  }),
  rx('digitalocean-token', /do[opr]_v1_[a-f0-9]{64}(?![a-f0-9])/g, { hints: ['_v1_'], notAfter: WORD }),
  rx('pypi-token', /pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g, { hints: ['pypi-'] }),
  rx('docker-token', /dckr_pat_[A-Za-z0-9_-]{20,}/g, { hints: ['dckr_pat_'], notAfter: WORD }),
  rx('groq-key', /gsk_[A-Za-z0-9]{40,}/g, { hints: ['gsk_'], notAfter: WORD }),
  rx('xai-key', /xai-[A-Za-z0-9]{40,}/g, { hints: ['xai-'], notAfter: WORD_DASH }),
  rx('perplexity-key', /pplx-[A-Za-z0-9]{40,}/g, { hints: ['pplx-'], notAfter: WORD_DASH }),
  rx('replicate-token', /r8_[A-Za-z0-9]{30,}/g, { hints: ['r8_'], notAfter: WORD }),
  rx('elevenlabs-key', /sk_[a-f0-9]{48}(?![A-Za-z0-9])/g, { hints: ['sk_'], notAfter: WORD }),
  rx('linear-key', /lin_api_[A-Za-z0-9]{40}/g, { hints: ['lin_api_'], notAfter: WORD }),
  rx('notion-token', /ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{43}(?![A-Za-z0-9])/g, {
    notAfter: WORD,
    ok: (v) => looksRandom(v.slice(v.indexOf('_') + 1)),
  }),
  rx('supabase-token', /sbp_[a-f0-9]{40}/g, { hints: ['sbp_'], notAfter: WORD }),
  rx('atlassian-token', /ATATT3[A-Za-z0-9_=-]{50,}/g, { hints: ['ATATT3'], notAfter: WORD }),
  rx('age-secret-key', /AGE-SECRET-KEY-1[0-9A-Z]{58}/g, { hints: ['AGE-SECRET-KEY-1'] }),
  rx('mailgun-key', /key-[0-9a-f]{32}(?![0-9a-f])/g, { hints: ['key-'], notAfter: WORD_DASH }),
  rx('postman-key', /PMAK-[a-f0-9]{24}-[a-f0-9]{34}/g, { hints: ['PMAK-'] }),
  rx('figma-token', /fig[dur]_[A-Za-z0-9_-]{20,}/g, { hints: ['fig'], notAfter: WORD }),
]

/** Literal starts of the token formats above: where a token split by whitespace may begin. */
const TOKEN_PREFIXES = [
  'sk-ant-',
  'sk-',
  'AKIA',
  'ASIA',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'glpat-',
  'xoxb-',
  'xoxp-',
  'xoxa-',
  'xoxs-',
  'sk_live_',
  'sk_test_',
  'rk_live_',
  'whsec_',
  'AIza',
  'GOCSPX-',
  'ya29.',
  'npm_',
  'hf_',
  'dckr_pat_',
  'gsk_',
  'xai-',
  'pplx-',
  'r8_',
  'lin_api_',
  'ntn_',
  'sbp_',
  'ATATT3',
  'figd_',
  'shpat_',
  'pypi-',
] as const
const REVERSED_PREFIXES = TOKEN_PREFIXES.map((x) => [...x].reverse().join(''))

// ---------- 2b. Officemates' own credentials ----------

/** The operator login link the hub prints (`/login#t=<admin token>`), and the session cookie. */
const LOGIN_TOKEN = rx('login-token', /\/login[#?](?:[^#\s]*&)?t=([A-Za-z0-9_-]{16,})/dg, {
  hints: ['/login'],
  group: 1,
})
const OM_SESSION = rx('session-cookie', /om_session=([A-Za-z0-9_-]{16,})/dg, {
  hints: ['om_session='],
  group: 1,
})
/** Invite codes (XXXX-XXXX-XX, 50 bits) next to `join` or `invite`: whoever has one can pair a machine. */
const INVITE_CODE = rx(
  'invite-code',
  /\b(?:join|invite)(?:[^\n]{0,100}?)(?<![0-9A-Za-z-])([0-9A-Za-z]{4}-[0-9A-Za-z]{4}-[0-9A-Za-z]{2})(?![0-9A-Za-z-])/dgi,
  {
    hints: ['join', 'invite'],
    ci: true,
    group: 1,
    ok: (v) => /\d/.test(v) || /^[A-Z0-9-]+$|^[a-z0-9-]+$/.test(v),
  },
)

// ---------- 3. keyword-anchored cloud secrets ----------

const AWS_SECRET = rx(
  'aws-secret-key',
  /(?:aws_?secret_?access_?key|aws_?secret_?key|secret_?access_?key)["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/dgi,
  { hints: ['secret'], ci: true, group: 1, notAfter: /[A-Za-z0-9]/ },
)

const AWS_SESSION = rx(
  'aws-session-token',
  /(?:aws_?session_?token|aws_?security_?token|session_?token)["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9/+=]{100,})/dgi,
  { hints: ['token'], ci: true, group: 1, notAfter: /[A-Za-z0-9]/ },
)

// ---------- 4. credentials in URLs, headers and cookies ----------

const isSchemeChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 45 || c === 46
const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122)

/** scheme://user:password@host keeps the user and redacts the password. */
const URL_PASSWORD: Rule = {
  hints: ['://'],
  find(text, _lower, push) {
    const creds = /([^\s:/?#@'"<>]{0,256}):([^\s/?#@'"<>]{1,512})@/y
    for (let i = text.indexOf('://'); i >= 0; i = text.indexOf('://', i + 3)) {
      let s = i
      while (s > 0 && i - s <= 30 && isSchemeChar(text.charCodeAt(s - 1))) s--
      if (i - s < 2 || !isLetter(text.charCodeAt(s))) continue
      creds.lastIndex = i + 3
      const m = creds.exec(text)
      const password = m?.[2]
      if (!m || password === undefined || !tokenNotPlaceholder(password)) continue
      const start = i + 3 + (m[1]?.length ?? 0) + 1
      push(start, start + password.length, 'url-password')
    }
  },
}

const AUTH_HEADER = rx(
  'auth-header',
  /(?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?(?:(?:bearer|basic|token|bot|digest|negotiate|ntlm|apikey|key|sso-key|aws4-hmac-sha256|hmac|signature)[ \t]+)?([^\s"'`,;]{8,})/dgi,
  { hints: ['authorization'], ci: true, group: 1, notAfter: WORD_DASH, ok: tokenNotPlaceholder },
)

const API_KEY_HEADER = rx(
  'auth-header',
  /(?:x-api-key|api-key|x-auth-token|x-access-token|x-goog-api-key|ocp-apim-subscription-key|x-figma-token|private-token|x-vault-token|x-shopify-access-token|x-api-token|x-subscription-token|x-rapidapi-key|xi-api-key|x-hasura-admin-secret)["']?[ \t]*[:=][ \t]*["']?([^\s"'`,;]{8,})/dgi,
  { hints: ['-key', '-token', '-secret'], ci: true, group: 1, notAfter: WORD_DASH, ok: tokenNotPlaceholder },
)

const AWS_SIGNATURE = rx('signature', /Signature=([A-Fa-f0-9]{32,})/dg, {
  hints: ['Signature='],
  group: 1,
  notAfter: WORD_DASH,
})

const BEARER = rx('bearer-token', /[Bb]earer[ \t]+([A-Za-z0-9._~+/=-]{16,})/dg, {
  hints: ['earer'],
  group: 1,
  notAfter: WORD_DASH,
  ok: (v) => tokenNotPlaceholder(v) && looksRandom(v),
})

function pushCookiePairs(body: string, offset: number, firstOnly: boolean, push: Push): void {
  let pos = 0
  for (const part of body.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) {
      const raw = part.slice(eq + 1)
      const lead = raw.length - raw.trimStart().length
      const value = raw.trim()
      if (value.length >= 8 && !isPlaceholder(value) && !isReference(value)) {
        const start = offset + pos + eq + 1 + lead
        push(start, start + value.length, 'cookie')
      }
    }
    if (firstOnly) return
    pos += part.length + 1
  }
}

const COOKIE_HEADER: Rule = {
  hints: ['cookie'],
  ci: true,
  find(text, _lower, push) {
    const re = /(?<![A-Za-z0-9_-])(set-cookie|cookie)["']?[ \t]*:[ \t]*["']?([^\r\n"']{1,4096})/dgi
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const ix = m.indices?.[2]
      if (!ix || m[2] === undefined) continue
      pushCookiePairs(m[2], ix[0], (m[1] ?? '').toLowerCase() === 'set-cookie', push)
    }
  },
}

const CURL_COOKIE: Rule = {
  hints: ['-b', '--cookie'],
  find(text, _lower, push) {
    const re = /(?<!\S)(?:-b|--cookie)[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))/dg
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const g = [1, 2, 3].find((n) => m?.[n] !== undefined)
      const ix = g === undefined ? undefined : m.indices?.[g]
      const body = g === undefined ? undefined : m[g]
      if (!ix || body === undefined || !body.includes('=')) continue
      pushCookiePairs(body, ix[0], false, push)
    }
  },
}

const SESSION_COOKIE = rx(
  'cookie',
  /(?:sessionid|session_id|session|sid|connect\.sid|phpsessid|jsessionid|laravel_session|_session|__session|remember_token|_gh_sess|auth_session|csrftoken)=([^\s;&"'<>,]{16,})/dgi,
  {
    hints: ['sess', 'sid', 'csrftoken', 'remember_token'],
    ci: true,
    group: 1,
    notAfter: /[A-Za-z0-9_.-]/,
    ok: (v) => looksRandom(v),
  },
)

/** ?token=..., &sig=..., #access_token=... in URLs and form bodies. */
const URL_SECRET = rx(
  'url-secret',
  /[?&#;]((?:[A-Za-z0-9]+[_.-])*(?:access_?token|refresh_?token|id_?token|auth_?token|session_?token|security_?token|token|api_?key|apikey|key|secret|client_?secret|sig|signature|password|passwd|pwd|pass|auth|credential|code_verifier))=([^&#\s"'<>\\]{4,})/dgi,
  {
    hints: ['='],
    group: 2,
    ok: (v, m) => {
      if (!tokenNotPlaceholder(v)) return false
      const name = (m[1] ?? '').toLowerCase()
      if (/(?:^|[_.-])key$/.test(name) && !/api_?key$/.test(name)) return v.length >= 8 && looksRandom(v)
      if (/pass|pwd/.test(name)) return v.length >= 4
      return v.length >= 6
    },
  },
)

// ---------- 5. keyword assignments: password=..., "api_key": "...", DB_PASSWORD=... ----------

const PASSWORD_WORDS = new Set(['password', 'passwd', 'pwd', 'pass', 'passphrase', 'passcode'])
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
const KEYWORD_HINTS = ['pass', 'pwd', 'secret', 'token', 'key', 'auth', 'credential'] as const

/** Lowercase words of an identifier: DB_PASSWORD, apiKey, x-api-key, APIKey, client.secret. */
function keyWords(key: string): string[] {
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

interface KeyKind {
  kind: string
  /** Weak keys (`*_KEY`, `auth`) need a random-looking value even in .env files. */
  weak: boolean
}

function keyKind(words: string[], envStyle: boolean): KeyKind | null {
  const last = words[words.length - 1]
  if (!last || META_WORDS.has(last)) return null
  if (words.includes('public') || words.includes('publishable')) return null
  if (words.some((w) => PASSWORD_WORDS.has(w))) return { kind: 'password', weak: false }
  if (words.includes('token')) return { kind: 'token', weak: false }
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
  if (envStyle && last === 'key') return { kind: 'api-key', weak: true }
  return null
}

function valueLooksSecret(raw: string, quoted: boolean, envStyle: boolean, weak: boolean): boolean {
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

function checkAssignment(text: string, l: number, r: number, push: Push): void {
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
  if (ve <= vs) return
  if (!valueLooksSecret(text.slice(vs, ve), quoted, envStyle, kk.weak)) return
  push(vs, ve, kk.kind)
}

const ASSIGNMENTS: Rule = {
  hints: KEYWORD_HINTS,
  ci: true,
  find(text, lower, push) {
    const low = lower()
    const n = text.length
    for (const kw of KEYWORD_HINTS) {
      for (let at = low.indexOf(kw); at >= 0; at = low.indexOf(kw, at + kw.length)) {
        let r = at + kw.length
        while (r < n && r - at < 100 && isIdentCode(text.charCodeAt(r))) r++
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
        checkAssignment(text, l, r, push)
      }
    }
  },
}

/** `--password hunter2xyz`, `--api-key "..."` (space-separated CLI values; `=` forms are assignments). */
const CLI_FLAG: Rule = {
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

// ---------- engine ----------

const RULES: readonly Rule[] = [
  PEM_BLOCK,
  ...TOKEN_RULES,
  AWS_SECRET,
  AWS_SESSION,
  LOGIN_TOKEN,
  OM_SESSION,
  INVITE_CODE,
  URL_PASSWORD,
  AUTH_HEADER,
  API_KEY_HEADER,
  AWS_SIGNATURE,
  COOKIE_HEADER,
  CURL_COOKIE,
  SESSION_COOKIE,
  BEARER,
  URL_SECRET,
  CLI_FLAG,
  ASSIGNMENTS,
  PROSE_SECRET,
]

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

// ---------- normalized view ----------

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

function normalizedView(text: string): View {
  if (!NON_ASCII.test(text)) return { text, start: null, end: null }
  // Most non-ASCII text (accents, Cyrillic, CJK) is already NFKC-stable and has no format characters.
  if (text.normalize('NFKC') === text && !FORMAT_CHAR.test(text)) return { text, start: null, end: null }
  let out = ''
  const start: number[] = []
  const end: number[] = []
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0
    const width = cp > 0xffff ? 2 : 1
    const ch = text.slice(i, i + width)
    let n = ch
    if (cp >= 0x80) {
      if (FORMAT_CHAR.test(ch)) n = ''
      else n = ch.normalize('NFKC')
    }
    for (let k = 0; k < n.length; k++) {
      start.push(i)
      end.push(i + width)
    }
    out += n
    i += width
  }
  return { text: out, start, end }
}

// ---------- hidden forms: split by whitespace, encoded, reversed ----------

const TOKEN_CHAR = /[A-Za-z0-9_+/=.-]/
/** A gap inside a token: up to three blanks or newlines, or a literal `\n` from JSON text. */
const GAP = /^(?:[ \t\r\n]|\\[nrt]){1,3}/

/** Runs a token rule on `s` and returns the end of a match that starts at 0, or -1. */
function tokenMatchAt0(s: string): { end: number; kind: string } | undefined {
  for (const rule of TOKEN_RULES) {
    let found: { end: number; kind: string } | undefined
    rule.find(
      s,
      () => s.toLowerCase(),
      (st, en, kind) => {
        if (st === 0 && !found) found = { end: en, kind }
      },
    )
    if (found) return found
  }
  return undefined
}

/**
 * Tokens split by blanks or newlines (`sk-ant-api03-\nQx7...`, `AKIA IOSF ODNN 7EXA MPLE`): starting at a
 * known prefix, joins following chunks while they look like token material (no lowercase-only words).
 */
function findSplitTokens(text: string, push: Push): void {
  for (const prefix of TOKEN_PREFIXES) {
    for (let at = text.indexOf(prefix); at >= 0; at = text.indexOf(prefix, at + prefix.length)) {
      if (at > 0 && /[A-Za-z0-9_-]/.test(text[at - 1] ?? '')) continue
      let pos = at
      while (pos < text.length && TOKEN_CHAR.test(text[pos] ?? '')) pos++
      let joined = text.slice(at, pos)
      const ends = [pos]
      const parts: number[] = [joined.length]
      for (let n = 0; n < 10 && joined.length < 300; n++) {
        const gap = GAP.exec(text.slice(pos, pos + 6))
        if (!gap) break
        let e = pos + gap[0].length
        const chunkStart = e
        while (e < text.length && TOKEN_CHAR.test(text[e] ?? '')) e++
        const chunk = text.slice(chunkStart, e)
        if (chunk.length < 2 || !/[0-9A-Z]/.test(chunk)) break
        joined += chunk
        parts.push(joined.length)
        ends.push(e)
        pos = e
      }
      if (parts.length < 2) continue
      // The longest join a token rule matches exactly, as long as it needed at least one chunk.
      for (let k = parts.length - 1; k >= 1; k--) {
        const m = tokenMatchAt0(joined.slice(0, parts[k]))
        if (m && m.end === parts[k] && m.end > (parts[0] ?? 0)) {
          push(at, ends[k] ?? pos, m.kind)
          break
        }
      }
    }
  }
}

const PRINTABLE = (b: number) => (b >= 0x20 && b < 0x7f) || b === 0x09 || b === 0x0a || b === 0x0d

/** Decoded bytes that read as text (at least 90% printable ASCII), else undefined. */
function asText(bytes: Buffer): string | undefined {
  if (bytes.length < 16) return undefined
  let ok = 0
  for (const b of bytes) if (PRINTABLE(b)) ok++
  return ok / bytes.length >= 0.9 ? bytes.toString('latin1') : undefined
}

/** base64/hex runs of 32+ characters and reversed tokens: decoded and scanned for the same secrets. */
function findHiddenTokens(text: string, push: Push, depth: number): void {
  const MAX_RUN = 16_384
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{32,}={0,2}/g)) {
    const run = m[0]
    if (run.length > MAX_RUN) continue
    const start = m.index ?? 0
    let decoded: string | undefined
    if (/^[0-9a-fA-F]+$/.test(run)) {
      if (run.length % 2 === 0) decoded = asText(Buffer.from(run, 'hex'))
    } else if (/[A-Z]/.test(run) && /[a-z]/.test(run)) {
      decoded = asText(Buffer.from(run.replace(/-/g, '+').replace(/_/g, '/'), 'base64'))
    }
    if (decoded !== undefined && depth < 2) {
      const inner = scanText(decoded, depth + 1)
      if (inner.length > 0) {
        const how = /^[0-9a-fA-F]+$/.test(run) ? 'hex' : 'base64'
        push(start, start + run.length, `${inner[0]?.kind ?? 'secret'}-${how}`)
        continue
      }
    }
    // A token written backwards: the run ends with a reversed prefix.
    if (REVERSED_PREFIXES.some((r) => run.endsWith(r) || run.slice(0, -2).endsWith(r))) {
      const rev = [...run].reverse().join('')
      const hit = tokenMatchAt0(rev)
      if (hit && hit.end >= rev.length - 2) push(start, start + run.length, `${hit.kind}-reversed`)
    }
  }
}

// ---------- engine ----------

/** Collects redaction ranges over `text` (in its own coordinates). */
function scanText(text: string, depth = 0): Hit[] {
  if (text.length < 8) return []
  let lowerCache: string | undefined
  const lower = () => {
    lowerCache ??= lowerAligned(text)
    return lowerCache
  }
  const guarded = protectedRanges(text)
  const hits: Hit[] = []
  let taken: Uint8Array | undefined
  const push: Push = (start, end, kind) => {
    if (end <= start) return
    taken ??= new Uint8Array(text.length)
    for (let i = start; i < end; i++) if (taken[i]) return
    for (const [s, e] of guarded) if (start < e && end > s) return
    taken.fill(1, start, end)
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
  findHiddenTokens(text, push, depth)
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
