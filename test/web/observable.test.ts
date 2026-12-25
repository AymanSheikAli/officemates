import { describe, expect, it } from 'vitest'
import { Observable, shallowEqual } from '../../web/src/app/observable'

describe('shallowEqual', () => {
  it('compares lists and plain objects by what is in them', () => {
    const x = {}
    expect(shallowEqual([1, x], [1, x])).toBe(true)
    expect(shallowEqual([1, 2], [1, 3])).toBe(false)
    expect(shallowEqual([1], [1, 2])).toBe(false)
    expect(shallowEqual({ a: 1, b: x }, { a: 1, b: x })).toBe(true)
    expect(shallowEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(shallowEqual({ a: undefined }, { b: undefined })).toBe(false)
  })

  it('never takes two different maps or sets for the same', () => {
    expect(shallowEqual(new Map([['a', 1]]), new Map([['b', 2]]))).toBe(false)
    expect(shallowEqual(new Map(), new Map([['b', 2]]))).toBe(false)
    expect(shallowEqual(new Set(['a']), new Set(['b']))).toBe(false)
    const same = new Map([['a', 1]])
    expect(shallowEqual(same, same)).toBe(true)
  })

  it('tells a list from an object, and a value from nothing', () => {
    expect(shallowEqual([], {})).toBe(false)
    expect(shallowEqual({}, null)).toBe(false)
    expect(shallowEqual(undefined, null)).toBe(false)
    expect(shallowEqual(Number.NaN, Number.NaN)).toBe(true)
  })
})

describe('Observable', () => {
  it('calls its listeners once per change, and not when nothing changed', () => {
    const o = new Observable({ a: 1, b: 2 })
    let calls = 0
    const off = o.subscribe(() => calls++)
    o.set({ a: 1 })
    expect(calls).toBe(0)
    o.set({ a: 2, b: 3 })
    expect(calls).toBe(1)
    expect(o.get()).toEqual({ a: 2, b: 3 })
    off()
    o.set({ a: 9 })
    expect(calls).toBe(1)
  })
})
