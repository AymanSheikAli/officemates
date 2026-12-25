import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pageKey, rememberPageKey } from '../../web/src/net/page-key'

/** localStorage of one browser; `full` makes every write fail. */
function storage(full = false) {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full) throw new Error('QuotaExceededError')
      items.set(k, v)
    },
    removeItem: (k: string) => void items.delete(k),
  }
}

beforeEach(() => rememberPageKey(null))
afterEach(() => {
  rememberPageKey(null)
  vi.unstubAllGlobals()
})

describe('the page key', () => {
  it('is kept in this browser until the person signs out', () => {
    const local = storage()
    vi.stubGlobal('localStorage', local)
    rememberPageKey('first')
    expect([...local.items.values()]).toEqual(['"first"'])
    expect(pageKey()).toBe('first')
    rememberPageKey(null)
    expect(local.items.size).toBe(0)
    expect(pageKey()).toBeNull()
  })

  it('is the one another tab got, when that signed in later', () => {
    const local = storage()
    vi.stubGlobal('localStorage', local)
    rememberPageKey('mine')
    for (const name of local.items.keys()) local.items.set(name, '"theirs"')
    expect(pageKey()).toBe('theirs')
  })

  it('lasts as long as the page when nothing can be stored', () => {
    rememberPageKey('no storage at all')
    expect(pageKey()).toBe('no storage at all')
    const full = storage(true)
    full.items.set('officemates.page-key', '"old"')
    vi.stubGlobal('localStorage', full)
    rememberPageKey('new')
    expect(pageKey()).toBe('new')
  })
})
