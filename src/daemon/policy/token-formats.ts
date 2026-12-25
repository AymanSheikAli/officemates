import { type Rule, WORD, WORD_DASH } from './scrub-rule'
import { hasDigit, hasLower, hasUpper, looksRandom, shannonEntropy } from './secret-shapes'

// The exact formats of tokens that say themselves what they are. Used by the scrubber (scrub.ts), which looks
// for them in text as it is, split by blanks, encoded and reversed.
//
// Time must stay linear in the length of the text, whatever it holds: a linked app writes it, and the hub does
// nothing else meanwhile. So a format is only tried where one of its literal starts occurs and `notAfter`
// allows a token to begin. Without that check first, "eyJeyJeyJ..." would be read to its end from every "eyJ".

interface TokenFormat {
  kind: string
  /** What a token begins with. Absent: `re` is short enough to be tried anywhere. */
  starts?: readonly string[]
  /** Sticky with `starts`, global without. */
  re: RegExp
  /** A token cannot begin after such a character. Covers what `re` repeats, unless `re` takes all of it. */
  notAfter?: RegExp
  ok?: (m: RegExpExecArray, text: string) => boolean
}

const B64_CHAR = /[A-Za-z0-9+/_-]/

/** Real OpenAI-style keys are random; kebab-case identifiers such as `sk-progress-bar-2` are not. */
function openAiTail(m: RegExpExecArray): boolean {
  const tail = m[1] ?? ''
  if (!hasDigit(tail) || !/[A-Za-z]/.test(tail)) return false
  if (/[-_]/.test(tail) && tail.split(/[-_]+/).every((seg) => /^(?:[a-z]+|\d+)$/.test(seg))) return false
  return shannonEntropy(tail) >= 3.3
}

/** Telegram tokens follow `bot` in API URLs (api.telegram.org/bot123:AA...) or stand alone. */
function telegramToken(m: RegExpExecArray, text: string): boolean {
  const prev = m.index > 0 ? (text[m.index - 1] ?? '') : ''
  const standalone = !prev || !/[0-9A-Za-z]/.test(prev) || text.slice(m.index - 3, m.index) === 'bot'
  return standalone && hasUpper(m[1] ?? '') && hasLower(m[1] ?? '')
}

const FORMATS: readonly TokenFormat[] = [
  { kind: 'anthropic-key', starts: ['sk-ant-'], re: /sk-ant-[A-Za-z0-9_-]{20,}/y, notAfter: WORD_DASH },
  {
    kind: 'openai-key',
    starts: ['sk-'],
    re: /sk-(?:proj-|svcacct-|admin-)?([A-Za-z0-9_-]{20,})/y,
    notAfter: WORD_DASH,
    ok: openAiTail,
  },
  {
    kind: 'aws-access-key',
    starts: ['AKIA', 'ASIA', 'ABIA', 'ACCA'],
    re: /[A-Z]{4}[0-9A-Z]{16}(?![A-Za-z0-9+/])/y,
    notAfter: /[A-Za-z0-9+/]/,
  },
  {
    kind: 'github-token',
    starts: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'],
    re: /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}/y,
    notAfter: WORD,
  },
  {
    kind: 'gitlab-token',
    starts: ['gl'],
    re: /gl(?:pat|dt|rt|ptt|cbt|oas|soat|imt|ffct|agent)-[A-Za-z0-9_-]{20,}/y,
    notAfter: WORD_DASH,
  },
  { kind: 'slack-token', starts: ['xox'], re: /xox[abprseo]-[A-Za-z0-9-]{10,}/y, notAfter: WORD_DASH },
  {
    kind: 'stripe-key',
    starts: ['sk_live_', 'sk_test_', 'rk_live_', 'rk_test_'],
    re: /[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/y,
    notAfter: WORD,
  },
  {
    kind: 'stripe-webhook-secret',
    starts: ['whsec_'],
    re: /whsec_[A-Za-z0-9+/=]{24,}/y,
    notAfter: WORD,
  },
  {
    kind: 'google-api-key',
    starts: ['AIza'],
    re: /AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/y,
    notAfter: B64_CHAR,
  },
  {
    kind: 'google-oauth-secret',
    starts: ['GOCSPX-'],
    re: /GOCSPX-[A-Za-z0-9_-]{28}/y,
    notAfter: WORD_DASH,
  },
  {
    kind: 'google-oauth-token',
    starts: ['ya29.'],
    re: /ya29\.[0-9A-Za-z_-]{20,}/y,
    notAfter: /[A-Za-z0-9_.-]/,
  },
  {
    kind: 'sendgrid-key',
    starts: ['SG.'],
    re: /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/y,
    notAfter: WORD_DASH,
  },
  { kind: 'npm-token', starts: ['npm_'], re: /npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/y, notAfter: WORD },
  {
    kind: 'huggingface-token',
    starts: ['hf_'],
    re: /hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])/y,
    notAfter: WORD,
    ok: (m) => looksRandom(m[0].slice(3), 3.5),
  },
  { kind: 'telegram-bot-token', re: /\d{8,10}:([A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g, ok: telegramToken },
  {
    kind: 'jwt',
    starts: ['eyJ'],
    re: /eyJ[A-Za-z0-9_-]{8,}\.(?:eyJ[A-Za-z0-9_-]{8,}\.(?:[A-Za-z0-9_-]{8,})?|[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/y,
    notAfter: B64_CHAR,
  },
  {
    kind: 'discord-token',
    re: /[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}(?![A-Za-z0-9_.-])/g,
    notAfter: WORD_DASH,
    ok: ({ 0: v }) => hasDigit(v) && hasUpper(v) && hasLower(v),
  },
  {
    kind: 'shopify-token',
    starts: ['shp'],
    re: /shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}(?![A-Za-z0-9])/y,
    notAfter: WORD,
  },
  {
    kind: 'digitalocean-token',
    starts: ['doo_v1_', 'dop_v1_', 'dor_v1_'],
    re: /do[opr]_v1_[a-f0-9]{64}(?![a-f0-9])/y,
    notAfter: WORD,
  },
  { kind: 'pypi-token', starts: ['pypi-'], re: /pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/y },
  { kind: 'docker-token', starts: ['dckr_pat_'], re: /dckr_pat_[A-Za-z0-9_-]{20,}/y, notAfter: WORD },
  { kind: 'groq-key', starts: ['gsk_'], re: /gsk_[A-Za-z0-9]{40,}/y, notAfter: WORD },
  { kind: 'xai-key', starts: ['xai-'], re: /xai-[A-Za-z0-9]{40,}/y, notAfter: WORD_DASH },
  { kind: 'perplexity-key', starts: ['pplx-'], re: /pplx-[A-Za-z0-9]{40,}/y, notAfter: WORD_DASH },
  { kind: 'replicate-token', starts: ['r8_'], re: /r8_[A-Za-z0-9]{30,}/y, notAfter: WORD },
  { kind: 'elevenlabs-key', starts: ['sk_'], re: /sk_[a-f0-9]{48}(?![A-Za-z0-9])/y, notAfter: WORD },
  { kind: 'linear-key', starts: ['lin_api_'], re: /lin_api_[A-Za-z0-9]{40}/y, notAfter: WORD },
  {
    kind: 'notion-token',
    starts: ['ntn_', 'secret_'],
    re: /ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{43}(?![A-Za-z0-9])/y,
    notAfter: WORD,
    ok: ({ 0: v }) => looksRandom(v.slice(v.indexOf('_') + 1)),
  },
  { kind: 'supabase-token', starts: ['sbp_'], re: /sbp_[a-f0-9]{40}/y, notAfter: WORD },
  { kind: 'atlassian-token', starts: ['ATATT3'], re: /ATATT3[A-Za-z0-9_=-]{50,}/y, notAfter: WORD },
  { kind: 'age-secret-key', starts: ['AGE-SECRET-KEY-1'], re: /AGE-SECRET-KEY-1[0-9A-Z]{58}/y },
  { kind: 'mailgun-key', starts: ['key-'], re: /key-[0-9a-f]{32}(?![0-9a-f])/y, notAfter: WORD_DASH },
  { kind: 'postman-key', starts: ['PMAK-'], re: /PMAK-[a-f0-9]{24}-[a-f0-9]{34}/y },
  { kind: 'figma-token', starts: ['fig'], re: /fig[dur]_[A-Za-z0-9_-]{20,}/y, notAfter: WORD },
]

/** The match of one format that begins exactly at `at`. */
function matchAt(format: TokenFormat, text: string, at: number): RegExpExecArray | undefined {
  if (format.notAfter && at > 0 && format.notAfter.test(text[at - 1] ?? '')) return undefined
  format.re.lastIndex = at
  return format.re.exec(text) ?? undefined
}

function* matchesOf(format: TokenFormat, text: string): Generator<RegExpExecArray> {
  const { starts, re, notAfter } = format
  if (!starts) {
    for (const m of text.matchAll(re)) {
      if (!notAfter || m.index === 0 || !notAfter.test(text[m.index - 1] ?? '')) yield m
    }
    return
  }
  for (const start of starts) {
    for (let at = text.indexOf(start); at >= 0; ) {
      const m = matchAt(format, text, at)
      if (m) yield m
      at = text.indexOf(start, at + (m ? m[0].length : 1))
    }
  }
}

function ruleOf(format: TokenFormat): Rule {
  return {
    name: format.kind,
    hints: format.starts,
    find(text, _lower, push) {
      for (const m of matchesOf(format, text)) {
        if (!format.ok || format.ok(m, text)) push(m.index, m.index + m[0].length, format.kind)
      }
    },
  }
}

/** One rule for each format, the more specific of two similar ones first. */
export const TOKEN_RULES: readonly Rule[] = FORMATS.map(ruleOf)

/** The token a string begins with. */
export function tokenAtStart(s: string): { end: number; kind: string } | undefined {
  for (const format of FORMATS) {
    if (!format.starts?.some((start) => s.startsWith(start))) continue
    const m = matchAt(format, s, 0)
    if (m && (!format.ok || format.ok(m, s))) return { end: m[0].length, kind: format.kind }
  }
  return undefined
}

/** Starts that are rare enough in ordinary text to look for a token that was split or reversed there. */
export const DISTINCT_STARTS: readonly string[] = [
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
]
