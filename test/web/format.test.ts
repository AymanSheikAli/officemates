import { describe, expect, it } from 'vitest'
import { ago, count, countdown, dayName, fileSize, remaining, span } from '../../web/src/ui/format'

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime()

describe('times in words', () => {
  it('names the day the way people do', () => {
    const now = at(2026, 12, 25)
    expect(dayName(at(2026, 12, 25, 1), now)).toBe('Today')
    expect(dayName(at(2026, 12, 24, 23), now)).toBe('Yesterday')
    expect(dayName(at(2026, 12, 21), now)).toBe('Monday')
    expect(dayName(at(2026, 12, 18), now)).toBe('18 December')
    expect(dayName(at(2025, 12, 25), now)).toBe('25 December 2025')
  })

  it('says how long something has lasted', () => {
    expect(span(20_000)).toBe('now')
    expect(span(60_000)).toBe('1 min')
    expect(span(59 * 60_000)).toBe('59 min')
    expect(span(26 * 3_600_000)).toBe('26 h')
    expect(span(72 * 3_600_000)).toBe('3 days')
    expect(span(-5)).toBe('now')
    expect(ago(5000)).toBe('just now')
    expect(ago(120_000)).toBe('2 min ago')
  })

  it('counts down', () => {
    expect(remaining(299_000)).toBe('5 min')
    expect(remaining(60_000)).toBe('60 s')
    expect(remaining(0)).toBe('0 s')
    expect(countdown(247_400)).toBe('4:07')
    expect(countdown(-1)).toBe('0:00')
  })

  it('counts things and sizes', () => {
    expect(count(1, 'agent')).toBe('1 agent')
    expect(count(0, 'agent')).toBe('0 agents')
    expect(count(2, 'entry', 'entries')).toBe('2 entries')
    expect(fileSize(999)).toBe('999 B')
    expect(fileSize(1400)).toBe('1 KB')
    expect(fileSize(2_340_000)).toBe('2.3 MB')
  })
})
