import { describe, expect, it } from 'vitest'
import { createRng, randomSeed } from '../../src/demo/rng'
import { isAborted, StoryAborted, sleep } from '../../src/demo/time'
import { World } from '../../src/demo/world'

describe('seeded rng', () => {
  it('replays the same sequence for the same seed', () => {
    const a = createRng(42)
    const b = createRng(42)
    const seqA = Array.from({ length: 50 }, () => a.next())
    const seqB = Array.from({ length: 50 }, () => b.next())
    expect(seqA).toEqual(seqB)
    expect(new Set(seqA).size).toBeGreaterThan(45)
    expect(createRng(43).next()).not.toBe(seqA[0])
  })

  it('stays in range and covers it', () => {
    const r = createRng(7)
    const seen = new Set<number>()
    for (let i = 0; i < 2000; i++) {
      const n = r.int(3, 9)
      expect(n).toBeGreaterThanOrEqual(3)
      expect(n).toBeLessThanOrEqual(9)
      seen.add(n)
      const f = r.between(1.5, 2.5)
      expect(f).toBeGreaterThanOrEqual(1.5)
      expect(f).toBeLessThan(2.5)
    }
    expect(seen.size).toBe(7)
  })

  it('picks, shuffles without losing items, and makes hex', () => {
    const r = createRng(1)
    const items = ['a', 'b', 'c', 'd', 'e']
    expect(items).toContain(r.pick(items))
    expect(r.shuffle(items).sort()).toEqual(items)
    expect(r.hex(7)).toMatch(/^[0-9a-f]{7}$/)
    expect(() => r.pick([])).toThrow()
  })

  it('forks independent streams that do not depend on how far the parent advanced', () => {
    const a = createRng(99)
    const b = createRng(99)
    b.next()
    b.next()
    expect(a.fork('story').next()).toBe(b.fork('story').next())
    expect(a.fork('story').next()).not.toBe(a.fork('world').next())
  })

  it('draws random seeds as unsigned 32-bit integers', () => {
    const s = randomSeed()
    expect(Number.isInteger(s)).toBe(true)
    expect(s).toBeGreaterThanOrEqual(0)
    expect(s).toBeLessThan(2 ** 32)
  })
})

describe('abortable sleep', () => {
  it('resolves after the delay and rejects with StoryAborted on abort', async () => {
    await sleep(5)
    const c = new AbortController()
    const p = sleep(10_000, c.signal)
    c.abort()
    await expect(p).rejects.toBeInstanceOf(StoryAborted)
    const done = new AbortController()
    done.abort()
    const err = await sleep(1, done.signal).catch((e: unknown) => e)
    expect(isAborted(err)).toBe(true)
  })
})

describe('world', () => {
  it('only moves PR, run and migration numbers forward', () => {
    const w = new World(createRng(5))
    const prs = [w.nextPr(), w.nextPr(), w.nextPr()]
    expect(prs[1]).toBeGreaterThan(prs[0] as number)
    expect(prs[2]).toBeGreaterThan(prs[1] as number)
    expect(w.nextCiRun()).toBeLessThan(w.nextCiRun())
    expect(w.nextMigration('orders_currency')).toBe('0042_orders_currency')
    expect(w.nextMigration('x')).toBe('0043_x')
    expect(w.sha()).toMatch(/^[0-9a-f]{7}$/)
  })

  it('tracks the next artifact version', () => {
    const w = new World(createRng(5))
    expect(w.nextVersion('a.yaml')).toBe(1)
    w.recordVersion('a.yaml', 1)
    w.recordVersion('a.yaml', 3)
    w.recordVersion('a.yaml', 2)
    expect(w.nextVersion('a.yaml')).toBe(4)
  })
})
