import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Answer, AnswerOutbox, cutAnswer } from '../../src/daemon/answers'
import { type ErrorCode, OfficematesError } from '../../src/shared/errors'
import { LIMITS } from '../../src/shared/limits'
import { MemoryLogger } from './helpers'

const NOTE = 'The full answer is in the session on box.'

describe('cutting a long answer', () => {
  it('leaves an answer that fits as it is, Markdown and all', () => {
    const text = '# Result\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1\n```\n  trailing  '
    expect(cutAnswer(text, NOTE)).toBe(text)
    const exact = 'x'.repeat(LIMITS.TEXT_MAX)
    expect(cutAnswer(exact, NOTE)).toBe(exact)
  })

  it('cuts at a line break and says where the rest is', () => {
    const text = Array.from({ length: 2_000 }, (_, i) => `line ${i} of the report`).join('\n')
    const cut = cutAnswer(text, NOTE)
    expect(cut.length).toBeLessThanOrEqual(LIMITS.TEXT_MAX)
    expect(cut.length).toBeGreaterThan(LIMITS.TEXT_MAX - 200)
    expect(cut).toMatch(/line \d+ of the report\n\nThe full answer is in the session on box\.$/)
  })

  it('closes a code block it cut open, so the note is not part of it', () => {
    const cut = cutAnswer(`Look:\n\`\`\`\n${'code\n'.repeat(100)}\`\`\`\n`, NOTE, 200)
    expect(cut.length).toBeLessThanOrEqual(200)
    expect(cut).toMatch(/code\n```\n\nThe full answer/)
  })

  it('cuts one endless line without splitting a character', () => {
    for (const max of [200, 201]) {
      const cut = cutAnswer('😀'.repeat(300), NOTE, max)
      expect(cut.length).toBeLessThanOrEqual(max)
      // A lone half of a character does not survive UTF-8.
      expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut)
    }
  })
})

describe('answers on their way to the hub', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const answer = (text: string) => ({ agentId: 'a1', replyTo: 'm1', text })

  /** A hub that fails with these codes first, then takes everything. */
  function outbox(...failures: ErrorCode[]) {
    const tried: Answer[] = []
    const taken: string[] = []
    const log = new MemoryLogger()
    const box = new AnswerOutbox(
      async (a) => {
        tried.push(a)
        const code = failures.shift()
        if (code) throw new OfficematesError(code, 'no')
        taken.push(a.text)
      },
      log,
      1_000,
    )
    return { box, tried, taken, log }
  }

  it('go out in order', async () => {
    const { box, taken } = outbox()
    box.post(answer('one'))
    box.post(answer('two'))
    await vi.runAllTimersAsync()
    expect(taken).toEqual(['one', 'two'])
    expect(box.size).toBe(0)
  })

  it('wait for the connection when it is down', async () => {
    const { box, tried, taken } = outbox('unavailable')
    box.post(answer('one'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tried).toHaveLength(1)
    await box.flush()
    expect(taken).toEqual(['one'])
  })

  it('are tried again with the same id when the hub is busy or its confirmation is lost', async () => {
    const { box, tried, taken, log } = outbox('rate_limited', 'timeout', 'conflict')
    box.post(answer('one'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(tried).toHaveLength(3)
    expect(new Set(tried.map((a) => a.id)).size).toBe(1)
    // "conflict": the hub has it already.
    expect(taken).toEqual([])
    expect(box.size).toBe(0)
    expect(log.text()).not.toContain('could not send')
  })

  it('that the hub refuses are logged without their text and do not block the next', async () => {
    const { box, taken, log } = outbox('forbidden')
    box.post(answer('the refused one'))
    box.post(answer('two'))
    await vi.runAllTimersAsync()
    expect(taken).toEqual(['two'])
    expect(log.text()).toContain('could not send an answer to the operator')
    expect(log.text()).not.toContain('the refused one')
  })

  it('do not pile up without end', async () => {
    const { box, taken } = outbox('unavailable')
    for (let i = 0; i < 25; i++) box.post(answer(`n${i}`))
    await vi.advanceTimersByTimeAsync(0)
    expect(box.size).toBe(20)
    await box.flush()
    expect(taken).toEqual(Array.from({ length: 20 }, (_, i) => `n${i + 5}`))
  })
})
