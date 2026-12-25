import { describe, expect, it } from 'vitest'
import { scrub } from '../../../src/daemon/policy/scrub'
import { shannonEntropy } from '../../../src/daemon/policy/secret-shapes'

// Fake credentials are assembled at run time from split prefixes and a seeded generator, so no
// realistic token literal lives in the repository (secret scanners and push protection stay quiet).
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const HEX = '0123456789abcdef'
const UPPER_NUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const B64 = `${B62}+/`
let seed = 1234567
function rnd(n: number, alphabet = B62): string {
  let out = ''
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    out += alphabet[(seed >>> 8) % alphabet.length]
  }
  return out
}
/** Random string guaranteed to mix upper, lower and digits (what the validators expect). */
const mixed = (n: number) => `Aa1${rnd(n - 3)}`
const p = (...parts: string[]) => parts.join('')

interface Case {
  name: string
  text: string
  secret: string
  kind: string
  keep?: string[]
}

function expectRedacted(c: Case): void {
  const r = scrub(c.text)
  expect(r.text, c.name).not.toContain(c.secret)
  expect(r.text).toContain(`[REDACTED:${c.kind}]`)
  expect(r.kinds).toContain(c.kind)
  expect(r.count).toBeGreaterThanOrEqual(1)
  for (const k of c.keep ?? []) expect(r.text).toContain(k)
}

describe('scrub: provider token formats', () => {
  const anthropic = p('sk-', 'ant-', 'api03-', mixed(60), '-', mixed(20), 'AA')
  const openaiLegacy = p('sk-', mixed(48))
  const openaiProject = p('sk-', 'proj-', mixed(60), '_', mixed(40), '-', mixed(30))
  const openrouter = p('sk-', 'or-v1-', rnd(64, HEX))
  const awsKey = p('AK', 'IA', rnd(16, UPPER_NUM))
  const ghp = p('gh', 'p_', mixed(36))
  const ghPat = p('github', '_pat_', mixed(22), '_', mixed(59))
  const glpat = p('gl', 'pat-', mixed(20))
  const slack = p('xo', 'xb-', rnd(12, '0123456789'), '-', rnd(12, '0123456789'), '-', mixed(24))
  const stripe = p('sk', '_live_', mixed(24))
  const stripeRestricted = p('rk', '_test_', mixed(24))
  const whsec = p('wh', 'sec_', mixed(32))
  const google = p('AI', 'za', 'Sy', mixed(33))
  const gocspx = p('GOC', 'SPX-', mixed(28))
  const ya29 = p('ya', '29.', mixed(60))
  const sendgrid = p('S', 'G.', mixed(22), '.', mixed(43))
  const npm = p('np', 'm_', mixed(36))
  const hf = p('h', 'f_', mixed(34))
  const telegram = p('123456789', ':', 'AA', mixed(33))
  const jwt = p('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0', '.', mixed(43))

  const cases: Case[] = [
    {
      name: 'anthropic key in .env',
      text: `ANTHROPIC_API_KEY=${anthropic}\n`,
      secret: anthropic,
      kind: 'anthropic-key',
      keep: ['ANTHROPIC_API_KEY='],
    },
    {
      name: 'openai legacy key in prose',
      text: `use ${openaiLegacy} for the call`,
      secret: openaiLegacy,
      kind: 'openai-key',
      keep: ['use ', ' for the call'],
    },
    {
      name: 'openai project key',
      text: `OPENAI_API_KEY="${openaiProject}"`,
      secret: openaiProject,
      kind: 'openai-key',
    },
    { name: 'openrouter key (sk-or-v1)', text: `key: ${openrouter}`, secret: openrouter, kind: 'openai-key' },
    {
      name: 'aws access key id',
      text: `aws_access_key_id = ${awsKey}`,
      secret: awsKey,
      kind: 'aws-access-key',
    },
    {
      name: 'github classic token',
      text: `git remote set-url origin https://${ghp}@github.com/o/r`,
      secret: ghp,
      kind: 'github-token',
      keep: ['@github.com/o/r'],
    },
    { name: 'github fine-grained token', text: `GH_TOKEN=${ghPat}`, secret: ghPat, kind: 'github-token' },
    { name: 'gitlab token', text: `PRIVATE: ${glpat}`, secret: glpat, kind: 'gitlab-token' },
    { name: 'slack bot token', text: `slack token ${slack}`, secret: slack, kind: 'slack-token' },
    {
      name: 'stripe live key',
      text: `Stripe(${JSON.stringify(stripe)})`,
      secret: stripe,
      kind: 'stripe-key',
    },
    {
      name: 'stripe restricted test key',
      text: stripeRestricted,
      secret: stripeRestricted,
      kind: 'stripe-key',
    },
    {
      name: 'stripe webhook secret',
      text: `endpoint secret ${whsec}`,
      secret: whsec,
      kind: 'stripe-webhook-secret',
    },
    { name: 'google api key', text: `?key=${google}`, secret: google, kind: 'google-api-key' },
    {
      name: 'google oauth client secret',
      text: `"client": "${gocspx}"`,
      secret: gocspx,
      kind: 'google-oauth-secret',
    },
    { name: 'google oauth access token', text: `token ${ya29}`, secret: ya29, kind: 'google-oauth-token' },
    { name: 'sendgrid key', text: `SENDGRID=${sendgrid}`, secret: sendgrid, kind: 'sendgrid-key' },
    {
      name: 'npm token',
      text: `//registry.npmjs.org/:_authToken=${npm}`,
      secret: npm,
      kind: 'npm-token',
      keep: ['//registry.npmjs.org/'],
    },
    { name: 'huggingface token', text: `login with ${hf}`, secret: hf, kind: 'huggingface-token' },
    {
      name: 'telegram bot token',
      text: `https://api.telegram.org/bot${telegram}/sendMessage`,
      secret: telegram,
      kind: 'telegram-bot-token',
    },
    { name: 'jwt', text: `session=${jwt}; Path=/`, secret: jwt, kind: 'jwt' },
  ]
  it.each(cases)('$name', (c) => expectRedacted(c))

  const more: [string, string][] = [
    ['discord-token', p('MT', rnd(22, B62), 'A1b', '.', 'Gx', rnd(4, B62), '.', mixed(38))],
    ['shopify-token', p('shp', 'at_', rnd(32, HEX))],
    ['digitalocean-token', p('do', 'p_v1_', rnd(64, HEX))],
    ['pypi-token', p('pypi-', 'AgEIcHlwaS5vcmc', mixed(70))],
    ['docker-token', p('dckr', '_pat_', mixed(27))],
    ['groq-key', p('gs', 'k_', mixed(52))],
    ['xai-key', p('xa', 'i-', mixed(80))],
    ['perplexity-key', p('ppl', 'x-', mixed(48))],
    ['replicate-token', p('r', '8_', mixed(37))],
    ['elevenlabs-key', p('s', 'k_', rnd(48, HEX))],
    ['linear-key', p('lin', '_api_', mixed(40))],
    ['notion-token', p('nt', 'n_', mixed(46))],
    ['supabase-token', p('sb', 'p_', rnd(40, HEX))],
    ['atlassian-token', p('ATA', 'TT3', mixed(60))],
    ['age-secret-key', p('AGE-SECRET-', 'KEY-1', rnd(58, UPPER_NUM))],
    ['mailgun-key', p('ke', 'y-', rnd(32, HEX))],
    ['postman-key', p('PM', 'AK-', rnd(24, HEX), '-', rnd(34, HEX))],
  ]
  it.each(more)('%s', (kind, token) => {
    const r = scrub(`value: ${token} end`)
    expect(r.kinds).toEqual([kind])
    expect(r.text).toBe(`value: [REDACTED:${kind}] end`)
  })
})

describe('scrub: keyword-anchored and structured secrets', () => {
  const aws40 = rnd(40, B64)
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    rnd(64, B64),
    rnd(64, B64),
    `${rnd(20, B64)}==`,
    '-----END RSA PRIVATE KEY-----',
  ].join('\n')
  const cases: Case[] = [
    {
      name: 'aws secret in credentials file',
      text: `[default]\naws_secret_access_key = ${aws40}\n`,
      secret: aws40,
      kind: 'aws-secret-key',
      keep: ['[default]'],
    },
    {
      name: 'aws secret in sts json output',
      text: `{"AccessKeyId": "x", "SecretAccessKey": "${aws40}"}`,
      secret: aws40,
      kind: 'aws-secret-key',
      keep: ['"AccessKeyId": "x"'],
    },
    {
      name: 'aws session token',
      text: `aws_session_token=${rnd(240, B64)}`,
      secret: '',
      kind: 'aws-session-token',
    },
    {
      name: 'PEM private key block',
      text: `key:\n${pem}\nafter`,
      secret: pem.split('\n')[1] ?? '',
      kind: 'private-key',
      keep: ['key:\n', '\nafter'],
    },
    {
      name: 'OpenSSH private key',
      text: `-----BEGIN OPENSSH PRIVATE KEY-----\n${rnd(70, B64)}\n-----END OPENSSH PRIVATE KEY-----`,
      secret: 'BEGIN OPENSSH',
      kind: 'private-key',
    },
    {
      name: 'postgres url password (user kept)',
      text: 'DATABASE_URL=postgres://app:Xk9mQ2vLp7@db.internal:5432/app',
      secret: 'Xk9mQ2vLp7',
      kind: 'url-password',
      keep: ['postgres://app:', '@db.internal:5432/app'],
    },
    {
      name: 'redis url with password only',
      text: 'redis://:Zq8wRt5yUi@cache:6379/0',
      secret: 'Zq8wRt5yUi',
      kind: 'url-password',
      keep: ['@cache:6379/0'],
    },
    {
      name: 'basic auth in an https url',
      text: 'curl https://deploy:Tr0ub4dor3x@ci.example.com/hook',
      secret: 'Tr0ub4dor3x',
      kind: 'url-password',
      keep: ['https://deploy:'],
    },
    {
      name: 'authorization bearer header',
      text: `-H "Authorization: Bearer ${mixed(40)}"`,
      secret: 'Bearer Aa1',
      kind: 'auth-header',
      keep: ['Authorization: Bearer '],
    },
    {
      name: 'authorization basic header',
      text: 'Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==',
      secret: 'dXNlcjpwYXNzd29yZDEyMw==',
      kind: 'auth-header',
    },
    {
      name: 'x-api-key header',
      text: `curl -H 'x-api-key: ${mixed(30)}' https://api`,
      secret: 'x-api-key: Aa1',
      kind: 'auth-header',
      keep: ['x-api-key: '],
    },
    {
      name: 'bearer token in a log line',
      text: `retrying with Bearer ${mixed(32)} now`,
      secret: 'Bearer Aa1',
      kind: 'bearer-token',
      keep: ['retrying with Bearer ', ' now'],
    },
    {
      name: 'url query access_token',
      text: `https://x.io/cb?access_token=${mixed(30)}&page=2`,
      secret: 'access_token=Aa1',
      kind: 'url-secret',
      keep: ['?access_token=', '&page=2'],
    },
    {
      name: 'azure sas signature',
      text: `https://acct.blob.core.windows.net/c/f?sv=2022&sig=Zx9${rnd(40, B62)}%3D`,
      secret: 'sig=Zx9',
      kind: 'url-secret',
      keep: ['?sv=2022&sig='],
    },
    {
      name: 'password in a query string',
      text: 'GET /login?user=bob&password=Swordfish9 HTTP/1.1',
      secret: 'Swordfish9',
      kind: 'url-secret',
      keep: ['user=bob'],
    },
    {
      name: 'token in a url fragment',
      text: `https://app/#access_token=${mixed(24)}`,
      secret: '#access_token=Aa1',
      kind: 'url-secret',
    },
    {
      name: 'json api_key',
      text: `{"api_key": "${rnd(32, HEX)}"}`,
      secret: '"api_key": "0',
      kind: 'api-key',
    },
    {
      name: 'yaml password',
      text: 'db:\n  password: Tr0ub4dor&3xyz\n  host: db',
      secret: 'Tr0ub4dor&3xyz',
      kind: 'password',
      keep: ['host: db'],
    },
    { name: 'python client_secret', text: `client_secret = "${mixed(30)}"`, secret: '"Aa1', kind: 'secret' },
    {
      name: 'typescript apiKey constant',
      text: `const apiKey = '${mixed(28)}'`,
      secret: "'Aa1",
      kind: 'api-key',
    },
    {
      name: '.env password even when short',
      text: 'DB_HOST=db\nDB_PASSWORD=s3cr3tPw\n',
      secret: 's3cr3tPw',
      kind: 'password',
      keep: ['DB_HOST=db'],
    },
    {
      name: '.env exported key',
      text: `export STRIPE_KEY=${mixed(24)}\n`,
      secret: 'Aa1',
      kind: 'api-key',
      keep: ['export STRIPE_KEY='],
    },
    {
      name: '.env quoted secret with comment',
      text: `JWT_SECRET="${mixed(32)}" # rotate monthly`,
      secret: 'Aa1',
      kind: 'secret',
      keep: ['# rotate monthly'],
    },
    {
      name: 'cli --password flag',
      text: 'mysql --password Hunter2xyz! -h db',
      secret: 'Hunter2xyz!',
      kind: 'password',
      keep: ['-h db'],
    },
    { name: 'cli --api-key= flag', text: `tool --api-key=${mixed(26)} run`, secret: '=Aa1', kind: 'api-key' },
    {
      name: 'php array password',
      text: `'password' => 'Pq7!xLm2#Zr9'`,
      secret: 'Pq7!xLm2#Zr9',
      kind: 'password',
    },
  ]
  it.each(cases)('$name', (c) => {
    if (!c.secret) {
      const r = scrub(c.text)
      expect(r.kinds).toContain(c.kind)
      return
    }
    expectRedacted(c)
  })

  it('redacts a service-account private_key with escaped newlines and keeps the other fields', () => {
    const body = `${rnd(64, B64)}\\n${rnd(64, B64)}\\n`
    const json = `{"type": "service_account", "private_key": "-----BEGIN PRIVATE KEY-----\\n${body}-----END PRIVATE KEY-----\\n", "client_email": "bot@proj.iam.gserviceaccount.com"}`
    const r = scrub(json)
    expect(r.kinds).toEqual(['private-key'])
    expect(r.text).not.toContain(body.slice(0, 30))
    expect(r.text).toContain('"client_email": "bot@proj.iam.gserviceaccount.com"')
  })

  it('redacts a truncated PEM block without END but keeps the prose after it', () => {
    const line1 = rnd(64, B64)
    const r = scrub(`-----BEGIN EC PRIVATE KEY-----\n${line1}\n${rnd(40, B64)}\n\nThat was the key.`)
    expect(r.text).not.toContain(line1)
    expect(r.text).toContain('That was the key.')
    expect(r.kinds).toEqual(['private-key'])
  })

  it('redacts every cookie value in a Cookie header and keeps the names', () => {
    const a = mixed(32)
    const b = mixed(20)
    const r = scrub(`Cookie: sid=${a}; theme=dark; csrftoken=${b}`)
    expect(r.count).toBe(2)
    expect(r.text).toBe('Cookie: sid=[REDACTED:cookie]; theme=dark; csrftoken=[REDACTED:cookie]')
  })

  it('redacts only the value of a Set-Cookie header, not its attributes', () => {
    const r = scrub(`Set-Cookie: session=${mixed(40)}; Path=/; HttpOnly; Secure`)
    expect(r.text).toBe('Set-Cookie: session=[REDACTED:cookie]; Path=/; HttpOnly; Secure')
  })

  it('redacts cookies passed to curl -b', () => {
    const r = scrub(`curl -b 'connect.sid=${mixed(30)}' https://app.local/api`)
    expect(r.kinds).toEqual(['cookie'])
    expect(r.text).toContain("-b 'connect.sid=[REDACTED:cookie]'")
  })

  it('keeps the azure connection string structure and redacts the account key', () => {
    const key = `${rnd(86, B64)}==`
    const r = scrub(
      `DefaultEndpointsProtocol=https;AccountName=acct;Account${'Key='}${key};EndpointSuffix=core.windows.net`,
    )
    expect(r.text).toBe(
      'DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=[REDACTED:azure-storage-key];EndpointSuffix=core.windows.net',
    )
  })

  it('keeps the slack webhook host and redacts the secret path', () => {
    const path = `T${rnd(8, UPPER_NUM)}/B${rnd(8, UPPER_NUM)}/${mixed(24)}`
    const r = scrub(`curl -X POST https://hooks.slack.com/services/${path}`)
    expect(r.text).toBe('curl -X POST https://hooks.slack.com/services/[REDACTED:slack-webhook]')
  })
})

describe('scrub: false-positive guards', () => {
  const imgData = `data:image/png;base64,iVBORw0KGgo${rnd(12000, B64)}=`
  const negatives: [string, string][] = [
    ['git sha', 'commit 3f786850e387550fdab836ed7e6dc881de23001b fixed it (3f78685)'],
    ['uuid', 'id: 123e4567-e89b-12d3-a456-426614174000'],
    ['base64 image data uri', `<img src="${imgData}">`],
    ['hex colours', 'color: #ff00aa; background: #0f0f0f; border-color: #ABCDEF'],
    ['semver and ranges', '"typescript": "^5.6.3", "next": "15.0.0-canary.12+build.7"'],
    ['file paths', 'see /Users/dev/proj/src/auth/token-store.ts and ~/.ssh/config for details'],
    ['getApiKey identifier', 'const k = getApiKey(); setAccessToken(k); refreshTokenIfNeeded()'],
    ['tokenizer config', 'tokenizer: "bert-base-uncased-tokenizer-v2", max_tokens: 4096'],
    ['short test fixture password', "createUser({ username: 'alice', password: 'pw' })"],
    ['placeholder fixture password', "login({ password: 'password' }); login({ password: 'test1234' })"],
    [
      'password read from a call',
      'const password = getPassword(); token = request.headers.get("authorization")',
    ],
    ['secret from the environment', 'apiKey: process.env.OPENAI_API_KEY, secret: os.environ["APP_SECRET"]'],
    ['type annotations', 'interface Creds { token: string; password?: string; apiKey: string | undefined }'],
    ['kubernetes secretKeyRef', 'valueFrom:\n  secretKeyRef:\n    name: db-credentials\n    key: password'],
    ['token_type field', '{"token_type": "Bearer", "expires_in": 3600}'],
    [
      'templated authorization header',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell or template syntax under test
      'headers: { Authorization: `Bearer ${token}` }, "Authorization": "Bearer <token>"',
    ],
    [
      'placeholder url password',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell or template syntax under test
      'postgres://user:password@localhost:5432/db and mysql://root:${DB_PASSWORD}@db/app',
    ],
    ['ordinary query strings', 'https://example.com/search?q=hello&page=2&sort=name&sort_key=created_at'],
    [
      'kebab identifiers starting with sk-',
      'class="sk-progress-bar-container-2" and the sk-learn-is-a-great-library note',
    ],
    ['huggingface identifier', 'from transformers import hf_tokenizer_config_loader'],
    ['prose about passwords', 'The password is required. Your token expires after one hour.'],
    ['i18n validation message', '{"password": "Your password must be at least eight characters long"}'],
    [
      'lockfile integrity',
      '"integrity": "sha512-Hj5c/3lYgknqDzr1v8Xyb3MYRMm2b8vOlHy+9QEHM3tnI5y1cBhC1kAd+O4k0V7b9EQSj5qWwoWjNC3Q7qGbFw=="',
    ],
    [
      'PWD and socket paths',
      'PWD=/Users/dev/proj/packages/web\nSSH_AUTH_SOCK=/private/tmp/com.apple.launchd.abc/Listeners',
    ],
    ['tokenizers env flag', 'TOKENIZERS_PARALLELISM=false\nNEXT_PUBLIC_API_KEY=pk_test_public_value_123'],
    ['react key props', '<li key={item.id}>{item.name}</li> and { key: "some-config-key-name" }'],
    ['secret santa flag', 'const secretSanta = true; let secret_name = "prod-db-credentials-v2"'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell or template syntax under test
    ['github actions secret reference', 'token: ${{ secrets.GITHUB_TOKEN }}'],
    ['comparison with an empty string', 'if (password === "") return; if (token != null) use(token)'],
    ['markdown about keys', '## API keys\nSet `OPENAI_API_KEY` in your shell. Keys start with `sk-`.'],
  ]
  it.each(negatives)('%s', (_name, text) => {
    const r = scrub(text)
    expect(r.count, r.text).toBe(0)
    expect(r.text).toBe(text)
  })
})

describe('scrub: mechanics', () => {
  it('returns short and empty text untouched', () => {
    expect(scrub('')).toEqual({ text: '', count: 0, kinds: [] })
    expect(scrub('ok')).toEqual({ text: 'ok', count: 0, kinds: [] })
  })

  it('counts every secret and lists distinct kinds sorted', () => {
    const t = `${p('AK', 'IA', rnd(16, UPPER_NUM))} and ${p('AK', 'IA', rnd(16, UPPER_NUM))} plus ${p('ey', 'J', mixed(20), '.', mixed(20), '.', mixed(20))}`
    const r = scrub(t)
    expect(r.count).toBe(3)
    expect(r.kinds).toEqual(['aws-access-key', 'jwt'])
  })

  it('is idempotent: scrubbing redacted text finds nothing more', () => {
    const t = `Authorization: Bearer ${mixed(40)}\nDB_PASSWORD=${mixed(12)}\n${p('gh', 'p_', mixed(36))}`
    const once = scrub(t)
    const twice = scrub(once.text)
    expect(once.count).toBe(3)
    expect(twice.count).toBe(0)
    expect(twice.text).toBe(once.text)
  })

  it('names the most specific kind once when rules overlap', () => {
    const jwt = p('ey', 'J', mixed(30), '.', mixed(30), '.', mixed(30))
    const r = scrub(`Authorization: Bearer ${jwt}`)
    expect(r).toEqual({ text: 'Authorization: Bearer [REDACTED:jwt]', count: 1, kinds: ['jwt'] })
  })

  it('does not double count a token used as a url password', () => {
    const ghp = p('gh', 'p_', mixed(36))
    const r = scrub(`https://x-access-token:${ghp}@github.com/o/r.git`)
    expect(r).toEqual({
      text: 'https://x-access-token:[REDACTED:github-token]@github.com/o/r.git',
      count: 1,
      kinds: ['github-token'],
    })
  })

  it('handles non-ASCII text around secrets without shifting offsets', () => {
    const key = p('AK', 'IA', rnd(16, UPPER_NUM))
    const r = scrub(`İstanbul ☃ ключ ${key} конец`)
    expect(r.text).toBe('İstanbul ☃ ключ [REDACTED:aws-access-key] конец')
  })

  it('computes Shannon entropy', () => {
    expect(shannonEntropy('aaaa')).toBe(0)
    expect(shannonEntropy('abcd')).toBe(2)
  })

  // The real budget is 20 ms on an idle machine (OFFICEMATES_STRICT_PERF=1 enforces it). In the default
  // parallel run dozens of test workers share the CPU, so the guard only catches large regressions there.
  const scrubBudgetMs = process.env.OFFICEMATES_STRICT_PERF === '1' ? 20 : 60

  it('scrubs 100 KB of mixed text within the time budget', () => {
    const chunk = [
      'const config = { retries: 3, timeout: 5000, endpoint: "https://api.example.com/v1/items?page=2" }',
      'Authorization header handling lives in src/auth/token-store.ts; see getApiKey() for details.',
      `DB_PASSWORD=${mixed(16)}`,
      'commit 3f786850e387550fdab836ed7e6dc881de23001b: update tokenizer and max_tokens settings',
      `{"api_key": "${rnd(32, HEX)}", "user": "alice", "password": "pw"}`,
      'the quick brown fox jumps over the lazy dog while the build cache warms up',
    ].join('\n')
    let text = ''
    while (text.length < 100_000) text += `${chunk}\n`
    text = text.slice(0, 100_000)
    scrub(text)
    scrub(text)
    let best = Number.POSITIVE_INFINITY
    let result = scrub(text)
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      result = scrub(text)
      best = Math.min(best, performance.now() - t0)
    }
    expect(result.count).toBeGreaterThan(100)
    expect(best).toBeLessThan(scrubBudgetMs)
  })

  it('stays fast on adversarial input (long identifier runs and many separators)', () => {
    const text = `${'a'.repeat(60_000)}=${';x'.repeat(10_000)}${'password'.repeat(2_000)}`
    const t0 = performance.now()
    scrub(text)
    expect(performance.now() - t0).toBeLessThan(200)
  })
})
