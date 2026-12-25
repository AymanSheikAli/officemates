import { describe, expect, it } from 'vitest'
import { RULES, scrub } from '../../../src/daemon/policy/scrub'
import type { Rule } from '../../../src/daemon/policy/scrub-rule'

// The hub scrubs what linked apps write, and does nothing else meanwhile. So no text may take more time than
// its length explains: each rule is timed here on the worst text we could think of for it. A rule that is
// quadratic takes minutes for the largest size, a linear one a small part of a second.

const KB = 1024
const SIZES = [16 * KB, 128 * KB, 1024 * KB]
/** Generous, for a busy computer: a linear rule needs about a tenth of it. */
const msFor = (size: number) => 100 + size / 500

const PEM = '-----BEGIN PRIVATE KEY-----'
const PEM_END = '-----END PRIVATE KEY-----'

/** For each rule the pieces of which its worst texts consist, repeated over the whole length. */
const PIECES: Record<string, string[]> = {
  'private-key': [
    PEM,
    `${PEM}\n`,
    `${PEM} \\n`,
    `${PEM}\nabc-def`,
    `${PEM} ${'x'.repeat(20_000)} ${PEM_END}`,
  ],
  'telegram-bot-token': ['1234567890:', '1234567890:aA'],
  'discord-token': ['M', `${'M'.repeat(24)}.`, 'Ma1.'],
  jwt: ['eyJ', 'eyJaaaaaaaa.', 'eyJaaaaaaaa.eyJ', '=eyJ'],
  'slack-webhook': ['hooks.slack.com/services/', 'hooks.slack.com/services/a/'],
  'azure-storage-key': ['AccountKey=', 'AccountKey=AAAA'],
  'aws-secret-key': ['secret_key', 'aws_secret_access_key=', 'secretkey='],
  'aws-session-token': ['session_token', 'session_token=', 'sessiontoken  '],
  'login-token': ['/login?', '/login#', '/login?&', '/login?t=', '/login?a&t=aaaa&'],
  'session-cookie': ['om_session=', 'om_session=a '],
  'invite-code': ['join ', 'join', 'invite-', 'ABCD-EFGH-JK ', 'join ABCD-', 'aBCD-EFGH-JK '],
  'url-password': ['a://', '://', 'a://b:', 'aaaaaaaaaa://b:c'],
  'auth-header': ['authorization', 'authorization:', 'authorization: bearer ', `authorization: $\{`],
  'api-key-header': ['x-api-key', 'x-api-key:', 'x-api-key: {{', 'x-api-key: <a'],
  signature: ['Signature=', 'Signature=abc'],
  'cookie-header': ['cookie:', 'cookie: ;', 'cookie: a=;', 'cookie "', 'cookie:"'],
  'curl-cookie': [' -b', ' -b "', ` -b "a -b 'b`, ' -b a=;', ' --cookie '],
  'session-cookie-pair': ['sid=', 'sid', '_session=', 'session session_id'],
  'bearer-token': ['bearer', 'bearer ', 'bearer example'],
  'url-secret': ['?a_', '?a', 'a_', '?key=', '&key', '?a_key', '?key=example', '?token=${'],
  'cli-flag': ['--a-', '--', 'a-', '--token ', '--token "', `--token "a--token 'b`, '--token {{{{', '-'],
  assignment: [
    'key',
    'key=',
    'password=',
    'password=example',
    'password=${',
    'password:',
    'password:{{',
    'password="',
    `password='password="`,
    'password=\\',
    'PASSWORD=<a\n',
    'keykeykey=',
    'auth_token_key=a.',
    'export ',
  ],
  'prose-secret': [
    'password ',
    'password',
    'password for a',
    'password for a for a ',
    'password is ',
    'password is example.',
    'password is ........',
    'pin-',
    'password-is-',
  ],
}

/** What precedes the repeated pieces, for texts whose worst part is one long run. */
const RUNS: Record<string, [string, string][]> = {
  'private-key': [
    [PEM, `\n${'A'.repeat(64)}`],
    [PEM, '\n'],
    [`${PEM}\n`, 'a-'],
  ],
  'login-token': [['/login?', 'a&']],
  'auth-header': [['authorization:', ' ']],
  'cookie-header': [['cookie: ', 'a=bbbbbbbb;']],
  'curl-cookie': [[' -b "', 'a=bbbbbbbb;']],
  'url-secret': [['?', 'a_']],
  'cli-flag': [
    ['--', 'a-'],
    ['--token ', ' '],
    ['--token "', 'a '],
  ],
  assignment: [
    ['password', ' '],
    ['password=', '='],
    ['', ' '],
  ],
  'prose-secret': [['password', ' ']],
}

const SEPARATORS = ['', ' ', '=', 'A1 ', `${'A1b2'.repeat(9)} `, `${'A1b2'.repeat(9)}.`]

/** The worst texts for a rule: its own ones, or its hints with everything that may stand between tokens. */
function worstFor(rule: Rule): [string, string][] {
  const pieces =
    PIECES[rule.name] ?? (rule.hints ?? []).flatMap((hint) => SEPARATORS.map((separator) => hint + separator))
  return [...pieces.map((piece): [string, string] => ['', piece]), ...(RUNS[rule.name] ?? [])]
}

const fill = ([before, piece]: [string, string], size: number) =>
  (before + piece.repeat(Math.ceil(size / piece.length))).slice(0, size)

function ms(run: () => void): number {
  const start = performance.now()
  run()
  return performance.now() - start
}

/** Every size in turn, and none after one that took too long. */
function expectLinear(texts: [string, string][], run: (text: string) => void): void {
  for (const parts of texts) {
    for (const size of SIZES) {
      const text = fill(parts, size)
      let took = ms(() => run(text))
      // Once more, so that a pause of the computer does not count.
      if (took >= msFor(size)) took = ms(() => run(text))
      expect(took, `${size / KB} KB of ${JSON.stringify(parts).slice(0, 80)}`).toBeLessThan(msFor(size))
    }
  }
}

describe('the time the scrubber takes', () => {
  it.each(RULES.map((rule) => [rule.name, rule] as const))('is linear for the rule %s', (_name, rule) => {
    const texts = worstFor(rule)
    expect(texts.length).toBeGreaterThan(0)
    expectLinear(texts, (text) => {
      const low = text.toLowerCase()
      rule.find(
        text,
        () => low,
        () => {},
      )
    })
  })

  it('is linear for tokens that were split, encoded or reversed', () => {
    const attack = (text: string) => Buffer.from(text).toString('base64')
    expectLinear(
      ['sk-A1 ', '=sk-A ', '=sk-', 'sk-A1 A1 A1 A1 ', 'r8_\n', 'ghp_\\n', `sk-${'A1'.repeat(140)} `].map(
        (x) => ['', x],
      ),
      scrub,
    )
    expectLinear(
      [
        `${attack('password=example password=example')} `,
        `${attack(attack('password=example password=example'))} `,
        `${attack('eyJ'.repeat(4000))} `,
        `${'A1b2'.repeat(9)}-ks `,
        `${'61'.repeat(20)} `,
        'Ab1+',
      ].map((x) => ['', x]),
      scrub,
    )
  }, 60_000)

  it('is linear for characters that change when they are normalized', () => {
    expectLinear(
      ['\u0301', 'a\u0301\u0323', '\u0323\u0301', '\ufdfa', '\u200b', '\uff50', '\u{1d400}', '\u3300'].map(
        (x) => ['', x],
      ),
      scrub,
    )
  }, 60_000)

  it('is linear for the worst texts of all rules together', () => {
    const image = 'data:image/png;base64,AAAA password=abcd1234XYZ '
    expectLinear(
      [
        'eyJ',
        'password=',
        'password=example',
        '/login?',
        'join ',
        '-----BEGIN PRIVATE KEY-----',
        'data:image/',
        image,
        'password=abcd1234XYZ ',
        '?token=abcd1234XYZ&',
        ' ',
        '-',
        'A',
      ].map((x) => ['', x]),
      scrub,
    )
  }, 60_000)

  it('knows a worst text for every rule without a literal start', () => {
    for (const rule of RULES) expect(rule.hints ?? PIECES[rule.name], rule.name).toBeDefined()
    for (const name of [...Object.keys(PIECES), ...Object.keys(RUNS)]) {
      expect(RULES.map((rule) => rule.name)).toContain(name)
    }
  })
})
