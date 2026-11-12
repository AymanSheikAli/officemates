import { describe, expect, it } from 'vitest'
import { InboundFilter, normalizeForRepeat } from '../../src/daemon/inbound'

describe('inbound filter', () => {
  it('drops an identical longer text from the same sender', () => {
    const f = new InboundFilter({ perSenderPerMinute: 100, repeatWindowMs: 60_000, repeatHistory: 4 })
    expect(f.check('a_s', 'a_r', 'Please confirm the schema for orders', 0)).toBe('ok')
    expect(f.check('a_s', 'a_r', '  please CONFIRM the schema   for orders ', 10)).toBe('repeat')
    expect(f.check('a_other', 'a_r', 'Please confirm the schema for orders', 20)).toBe('ok')
    expect(f.check('a_s', 'a_r2', 'Please confirm the schema for orders', 30)).toBe('ok')
    expect(f.check('a_s', 'a_r', 'Please confirm the schema for orders', 70_000)).toBe('ok')
  })

  it('lets short acknowledgements repeat', () => {
    const f = new InboundFilter()
    expect(f.check('a_s', 'a_r', 'ok', 0)).toBe('ok')
    expect(f.check('a_s', 'a_r', 'ok', 1)).toBe('ok')
  })

  it('rate limits per sender and recipient per minute', () => {
    const f = new InboundFilter({ perSenderPerMinute: 3, repeatWindowMs: 1, repeatHistory: 1 })
    expect([0, 1, 2, 3].map((i) => f.check('a_s', 'a_r', `msg number ${i} with text`, i))).toEqual([
      'ok',
      'ok',
      'ok',
      'rate',
    ])
    expect(f.check('a_s', 'a_r', 'later message here', 61_000)).toBe('ok')
  })

  it('normalizes for the repeat check and prunes idle senders', () => {
    expect(normalizeForRepeat('  A\n\tB  ')).toBe('a b')
    const f = new InboundFilter()
    f.check('a_s', 'a_r', 'something long enough', 0)
    f.prune(24 * 60 * 60_000)
    expect(f.check('a_s', 'a_r', 'something long enough', 24 * 60 * 60_000 + 1)).toBe('ok')
  })
})
