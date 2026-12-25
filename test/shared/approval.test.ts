import { describe, expect, it } from 'vitest'
import { requestFields, showsEverything } from '../../src/shared/approval'

const command = { name: 'command', value: 'npm test', length: 8, truncated: false, redacted: false }

describe('what the office knows of a permission request', () => {
  it('takes the fields a machine sends', () => {
    const request = { detail: 'ignored', fields: [command], complete: true }
    expect(requestFields(request)).toEqual([command])
    expect(showsEverything(request)).toBe(true)
  })

  it('reads the single piece of JSON that machines before 0.2 send', () => {
    const detail = JSON.stringify({ command: 'npm test', timeout: 5000 })
    expect(requestFields({ detail })).toEqual([
      command,
      { ...command, name: 'timeout', value: '5000', length: 4 },
    ])
    expect(showsEverything({ detail })).toBe(true)
    expect(requestFields({ detail: 'npm test' })).toEqual([{ ...command, name: 'input' }])
  })

  it('believes a machine that says the tool takes no input', () => {
    expect(showsEverything({ detail: '{}', fields: [], complete: true })).toBe(true)
  })

  it('knows when something is missing', () => {
    expect(showsEverything({ detail: '' })).toBe(false)
    expect(showsEverything({ detail: '', fields: [] })).toBe(false)
    expect(showsEverything({ detail: '', fields: [command], complete: false })).toBe(false)
    expect(showsEverything({ detail: '', fields: [{ ...command, truncated: true }] })).toBe(false)
    expect(showsEverything({ detail: '', fields: [{ ...command, redacted: true }] })).toBe(false)
    expect(showsEverything({ detail: '{"command":"curl -H [REDACTED:jwt]"}' })).toBe(false)
    expect(showsEverything({ detail: 'x'.repeat(4000) })).toBe(false)
  })
})
