import { useEffect, useReducer, useRef } from 'preact/hooks'

export interface Source<S> {
  get(): S
  subscribe(fn: () => void): () => void
}

/** Small observable value for UI state (tabs, selection, theme). */
export class Observable<S extends object> implements Source<S> {
  private value: S
  private readonly subs = new Set<() => void>()

  constructor(initial: S) {
    this.value = initial
  }

  get(): S {
    return this.value
  }

  set(patch: Partial<S>): void {
    let changed = false
    for (const k of Object.keys(patch) as (keyof S)[]) {
      if (!Object.is(this.value[k], patch[k])) {
        changed = true
        break
      }
    }
    if (!changed) return
    this.value = { ...this.value, ...patch }
    for (const fn of [...this.subs]) fn()
  }

  subscribe(fn: () => void): () => void {
    this.subs.add(fn)
    return () => {
      this.subs.delete(fn)
    }
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype

/**
 * Lists and plain objects are the same when everything in them is. Anything else has to be the very same
 * value: a Map or a Set has no keys to compare, so two different ones would look alike.
 */
export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  if (!isRecord(a) || !isRecord(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && Object.is(a[k], b[k]))
}

/**
 * Re-renders only when the selected slice changes (shallow compare by default). While it does not, the very
 * same value comes back, so it can be a dependency of a memo.
 */
export function useSelect<S, T>(
  src: Source<S>,
  sel: (s: S) => T,
  eq: (a: T, b: T) => boolean = shallowEqual,
): T {
  const [, force] = useReducer((x: number) => x + 1, 0)
  const selRef = useRef(sel)
  selRef.current = sel
  const value = sel(src.get())
  const valRef = useRef(value)
  if (!eq(value, valRef.current)) valRef.current = value
  useEffect(() => {
    const check = () => {
      if (!eq(selRef.current(src.get()), valRef.current)) force(0)
    }
    const off = src.subscribe(check)
    // The source may have changed between render and subscribe (the fixture fast-forwards synchronously).
    check()
    return off
  }, [src])
  return valRef.current
}
