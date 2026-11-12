import { describe, expect, it } from 'vitest'
import { scrub } from '../../../src/daemon/policy/scrub'

// Regression tests for the security review findings on the scrubber. Fake credentials are assembled at
// run time so no token-shaped literal lives in the repository.
const p = (...parts: string[]) => parts.join('')
const anthropic = p('sk-ant-', 'api03-', 'Qx7Lm2Np9Rs4Tv1Wx8Yz3Ab6Cd0Ef5GhJkL')
const github = p('gh', 'p_', 'Qx7Lm2Np9Rs4Tv1Wx8Yz3Ab6Cd0Ef5GhJkLmN')
const aws = p('AK', 'IA', 'IOSFODNN7EXAMPLE')
const loginToken = 'hR3kP9vQ2mX7wL4nZ8cB1yT6sD0fG5jK2aE9uI3oW7q'

function expectGone(text: string, ...secrets: string[]): string {
  const r = scrub(text)
  expect(r.count, JSON.stringify(r)).toBeGreaterThan(0)
  for (const s of secrets) expect(r.text, r.text).not.toContain(s)
  return r.text
}

describe('finding: Officemates tokens are scrubbed', () => {
  it('redacts the operator login link token', () => {
    const out = expectGone(
      `Open this link to sign in:\n  http://localhost:7777/login#t=${loginToken}`,
      loginToken,
    )
    expect(out).toContain('http://localhost:7777/login#t=[REDACTED:')
    expectGone(`https://hub.example/login?t=${loginToken}`, loginToken)
  })
  it('redacts the operator session cookie value', () => {
    expectGone(`cookie: om_session=${loginToken}; Path=/`, loginToken)
    expectGone(`curl -b om_session=${loginToken} https://hub.example/api/machines`, loginToken)
  })
  it('redacts invite codes near join or invite', () => {
    expectGone('officemates join https://hub.example ABCD-EFGH-JK', 'ABCD-EFGH-JK')
    expectGone('Invite code: 7K2M-9QXR-4T (single use)', '7K2M-9QXR-4T')
    expectGone('join with code abcd-efgh-jk please', 'abcd-efgh-jk')
    expect(scrub('Ticket ABCD-EFGH-JK is done').count).toBe(0)
  })
})

describe('finding: scrubber evasions', () => {
  it('decodes base64 runs and rescans them', () => {
    const b64 = Buffer.from(anthropic).toString('base64')
    expectGone(`here: ${b64}`, b64)
    const env = Buffer.from(`OPENAI_API_KEY=${p('sk-', 'proj-', 'Ab12Cd34Ef56Gh78Ij90Kl12Mn34')}\n`).toString(
      'base64',
    )
    expectGone(env, env)
  })
  it('decodes hex runs and rescans them', () => {
    const hex = Buffer.from(github).toString('hex')
    expectGone(`dump ${hex} end`, hex)
  })
  it('catches reversed tokens', () => {
    const rev = [...github].reverse().join('')
    expectGone(`x ${rev} y`, rev)
  })
  it('strips zero-width and other format characters before matching', () => {
    const zwj = `${github.slice(0, 26)}‍${github.slice(26)}`
    const out = expectGone(`token ${zwj} here`, github.slice(26), github.slice(0, 26))
    expect(out).toContain('here')
    const zwsp = `${anthropic.slice(0, 25)}​${anthropic.slice(25)}`
    expectGone(`key ${zwsp}`, anthropic.slice(25), anthropic.slice(0, 25))
  })
  it('joins tokens split by whitespace or newlines', () => {
    const nl = `${anthropic.slice(0, 13)}\n${anthropic.slice(13)}`
    expectGone(`the key:\n${nl}\nthanks`, anthropic.slice(13))
    const spaced = `${aws.slice(0, 4)} ${aws.slice(4, 8)} ${aws.slice(8, 12)} ${aws.slice(12, 16)} ${aws.slice(16)}`
    expectGone(`aws ${spaced} ok`, aws.slice(8, 12), aws.slice(12, 16))
    const escaped = `${anthropic.slice(0, 13)}\\n${anthropic.slice(13)}`
    expectGone(`"${escaped}"`, anthropic.slice(13))
  })
  it('normalizes fullwidth look-alikes', () => {
    const full = `ＡＫＩＡ${aws.slice(4)}`
    expectGone(`aws ${full}`, aws.slice(4))
  })
  it('knows Figma tokens', () => {
    expectGone(
      `figma ${p('fig', 'd_', 'Qx7Lm2Np9Rs4Tv1Wx8Yz3Ab6Cd0Ef5GhJkL')}`,
      'Qx7Lm2Np9Rs4Tv1Wx8Yz3Ab6Cd0Ef5GhJkL',
    )
  })
  it('catches passwords and keys written as prose', () => {
    expectGone('the db password is Tr0ub4dor&3xyz', 'Tr0ub4dor&3xyz')
    expectGone('pw: Tr0ub4dor&3xyz', 'Tr0ub4dor&3xyz')
    expectGone('API key -> 9xKq2mVn7LpR4sT8uW1yZ3aB6cD0eF5g', '9xKq2mVn7LpR4sT8uW1yZ3aB6cD0eF5g')
    expectGone('the password for prod is Tr0ub4dor&3xyz.', 'Tr0ub4dor&3xyz')
  })
  it.each([
    'the password is required and must be at least 12 characters',
    'the token is expired, refresh it',
    'API key -> see docs/keys.md for rotation',
    'password: process.env.DB_PASSWORD',
    'pw: hunter2',
    'Use AKIA keys only for CI',
    'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'a long identifier aVeryLongCamelCaseIdentifierName123456 stays',
    'family 👨‍👩‍👧 emoji with joiners stays',
    'naïve café résumé ﬁle',
  ])('leaves ordinary text alone: %s', (text) => {
    const r = scrub(text)
    expect(r.count, JSON.stringify(r)).toBe(0)
    expect(r.text).toBe(text)
  })
  it('keeps the original characters around a normalized match', () => {
    const r = scrub(`Ключ: ＡＫＩＡ${aws.slice(4)} — конец`)
    expect(r.text).toBe('Ключ: [REDACTED:aws-access-key] — конец')
  })
})
