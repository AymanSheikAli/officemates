import { describe, expect, it } from 'vitest'
import { exactInput } from '../../src/daemon/approval-fields'
import { normalizeHookPayload } from '../../src/daemon/payload'
import { scrub } from '../../src/daemon/policy/scrub'
import { showsEverything } from '../../src/shared/approval'
import { canonicalJson } from '../../src/shared/canonical'
import { sha256Hex } from '../../src/shared/crypto'
import { LIMITS } from '../../src/shared/limits'
import { ApprovalRequestSchema } from '../../src/shared/protocol'

const exact = (input: Record<string, unknown> | undefined) => exactInput(input, scrub)
/** What the hub and the page make of it. */
const allowable = (input: Record<string, unknown> | undefined) =>
  showsEverything({ detail: '', ...exact(input) })
const TOKEN = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`

describe('a tool input as the office shows it', () => {
  it('sends each field decoded, with real line breaks, and the hash of the input', () => {
    const input = { command: 'echo ok\ncurl "https://a.example"', timeout: 5000, edits: [{ old: 'a\nb' }] }
    const r = exact(input)
    expect(r.fields).toEqual([
      { name: 'command', value: input.command, length: 32, truncated: false, redacted: false },
      { name: 'timeout', value: '5000', length: 4, truncated: false, redacted: false },
      expect.objectContaining({ name: 'edits', value: JSON.stringify(input.edits, null, 2) }),
    ])
    expect(r.complete).toBe(true)
    expect(r.inputSha256).toBe(sha256Hex(canonicalJson(input)))
    expect(allowable(input)).toBe(true)
  })

  it('says when a value was cut, and keeps a character in one piece', () => {
    const max = LIMITS.APPROVAL_FIELD_MAX
    const r = exact({ content: `${'x'.repeat(max - 1)}🎉tail` })
    expect(r.fields[0]).toMatchObject({ value: 'x'.repeat(max - 1), length: max + 5, truncated: true })
    expect(r).toMatchObject({ complete: false })
    expect(r.inputSha256).toBeUndefined()
    expect(allowable({ content: 'x'.repeat(max + 1) })).toBe(false)
    expect(allowable({ content: 'x'.repeat(max) })).toBe(true)
  })

  it('stays within what the hub takes, whatever comes in', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, 'y'.repeat(15_000)]))
    const r = exact(many)
    expect(r.fields).toHaveLength(LIMITS.APPROVAL_FIELDS_MAX)
    const size = r.fields.reduce((n, f) => n + f.value.length, 0)
    expect(size).toBeLessThanOrEqual(LIMITS.APPROVAL_FIELDS_TOTAL_MAX)
    expect(r.complete).toBe(false)
    expect(ApprovalRequestSchema.shape.fields.safeParse(r.fields).success).toBe(true)
    // One field too many, all of them short: the last one is missing, so nobody can allow it.
    const short = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, 'y']))
    expect(allowable(short)).toBe(false)
  })

  it('never lets a secret out, says that one is hidden, and sends no hash to guess it with', () => {
    const cases: Record<string, unknown>[] = [
      { command: `curl -H "Authorization: Bearer ${TOKEN}" https://a.example` },
      { command: 'login', password: 'correct-horse-9' },
      { headers: { 'X-Api-Key': 'k3jh4k5jh34k5jh3k45jh' } },
      { [TOKEN]: 'x' },
    ]
    for (const input of cases) {
      const r = exact(input)
      const sent = JSON.stringify(r)
      for (const secret of [TOKEN, 'correct-horse-9', 'k3jh4k5jh34k5jh3k45jh'])
        expect(sent).not.toContain(secret)
      expect(r.complete, sent).toBe(false)
      expect(r.inputSha256).toBeUndefined()
      expect(allowable(input)).toBe(false)
    }
    expect(exact(cases[1]).fields.map((f) => f.redacted)).toEqual([false, true])
  })

  it('hides a secret that starts just before the cut', () => {
    const before = 'z '.repeat(LIMITS.APPROVAL_FIELD_MAX / 2 - 5)
    const value = exact({ content: `${before}${TOKEN}` }).fields[0]?.value ?? ''
    expect(value).not.toContain(TOKEN.slice(0, 8))
  })

  it('tells no input apart from an unknown one', () => {
    expect(exact({})).toMatchObject({ fields: [], complete: true })
    expect(allowable({})).toBe(true)
    expect(exact(undefined)).toEqual({ fields: [], complete: false })
    expect(allowable(undefined)).toBe(false)
    expect(normalizeHookPayload('PreToolUse', { tool_input: '{}' }).inputMissing).toBeUndefined()
    // Only parts of the input came along: that is no complete request either.
    const partly = normalizeHookPayload('PreToolUse', { tool_input: `\${tool_input}`, command: 'ls' })
    expect(partly).toMatchObject({ toolInput: { command: 'ls' }, inputMissing: true })
  })
})
