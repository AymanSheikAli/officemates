// Scrubber rules for credentials with a recognizable place: key blocks, URLs, headers, cookies and the
// credentials of Officemates itself. How a rule has to be written is explained in scrub-rule.ts.

import { type Push, type Rule, rx, WORD_DASH } from './scrub-rule'
import { looksRandom, tokenNotPlaceholder } from './secret-shapes'

// ---------- private key blocks ----------

const PEM_BEGIN = /-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g
const PEM_END = /-----END[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g
/** What follows the first line of a block whose last line is missing: header lines and base64. */
const PEM_BODY = /(?:(?:\s|\\[nr])+(?:[A-Za-z0-9+/=]{16,}|[A-Za-z-]+:[^\r\n]*))*/y
const PEM_MAX = 20_000

/** Both kinds of lines are walked once, side by side: a search for the end from every beginning is quadratic. */
export const PEM_BLOCK: Rule = {
  name: 'private-key',
  hints: ['PRIVATE KEY'],
  find(text, _lower, push) {
    const ends = text.matchAll(PEM_END)
    let end = ends.next()
    let done = 0
    for (const m of text.matchAll(PEM_BEGIN)) {
      if (m.index < done) continue
      const body = m.index + m[0].length
      while (!end.done && end.value.index < body) end = ends.next()
      if (!end.done && end.value.index - body <= PEM_MAX) {
        done = end.value.index + end.value[0].length
      } else {
        PEM_BODY.lastIndex = body
        done = body + (PEM_BODY.exec(text)?.[0].length ?? 0)
      }
      push(m.index, done, 'private-key')
    }
  },
}

// ---------- parts of a longer text that is not secret itself ----------

const SLACK_WEBHOOK = rx(
  'slack-webhook',
  /hooks\.slack\.com\/(?:services|workflows|triggers)\/([A-Za-z0-9/_-]{20,})/dg,
  {
    hints: ['hooks.slack.com'],
    group: 1,
  },
)
const AZURE_KEY = rx('azure-storage-key', /AccountKey=([A-Za-z0-9+/]{40,}={0,2})/dg, {
  hints: ['AccountKey='],
  group: 1,
})

// ---------- Officemates' own credentials ----------

/** The operator login link the hub prints (`/login#t=<admin token>`), and the session cookie. */
const LOGIN_TOKEN: Rule = {
  name: 'login-token',
  hints: ['/login'],
  find(text, _lower, push) {
    // The whole address first: from each `/login?` to a far `&t=` would be quadratic.
    for (const address of text.matchAll(/\/login[#?]\S*/g)) {
      for (const m of address[0].matchAll(/[#?&]t=([A-Za-z0-9_-]{16,})/g)) {
        const start = address.index + m.index + 3
        push(start, start + (m[1]?.length ?? 0), 'login-token')
      }
    }
  },
}
const OM_SESSION = rx('session-cookie', /om_session=([A-Za-z0-9_-]{16,})/dg, {
  hints: ['om_session='],
  group: 1,
})

/** Invite codes (XXXX-XXXX-XX, 50 bits) after `join` or `invite`: whoever has one can pair a machine. */
const INVITE_CODE: Rule = {
  name: 'invite-code',
  hints: ['join', 'invite'],
  ci: true,
  find(text, _lower, push) {
    const codes = /(?<![0-9A-Za-z-])[0-9A-Za-z]{4}-[0-9A-Za-z]{4}-[0-9A-Za-z]{2}(?![0-9A-Za-z-])/g
    for (const { 0: code, index } of text.matchAll(codes)) {
      if (!/\d/.test(code) && !/^[A-Z0-9-]+$|^[a-z0-9-]+$/.test(code)) continue
      // The word stands at most 100 characters before the code, on the same line.
      const line =
        text
          .slice(Math.max(0, index - 107), index)
          .split('\n')
          .at(-1) ?? ''
      if (/\b(?:join|invite)/i.test(line)) push(index, index + code.length, 'invite-code')
    }
  },
}

// ---------- keyword-anchored cloud secrets ----------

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

// ---------- credentials in URLs, headers and cookies ----------

const isSchemeChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 45 || c === 46
const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122)

/** scheme://user:password@host keeps the user and redacts the password. */
const URL_PASSWORD: Rule = {
  name: 'url-password',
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
  'api-key-header',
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
      if (value.length >= 8 && tokenNotPlaceholder(value)) {
        const start = offset + pos + eq + 1 + lead
        push(start, start + value.length, 'cookie')
      }
    }
    if (firstOnly) return
    pos += part.length + 1
  }
}

const COOKIE_HEADER: Rule = {
  name: 'cookie-header',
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
  name: 'curl-cookie',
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
  'session-cookie-pair',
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

export const CREDENTIAL_RULES: readonly Rule[] = [
  SLACK_WEBHOOK,
  AZURE_KEY,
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
]
