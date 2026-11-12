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

export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    return ka.every((k) => Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  }
  return false
}

/** Re-renders only when the selected slice changes (shallow compare by default). */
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
  valRef.current = value
  useEffect(() => {
    const check = () => {
      const next = selRef.current(src.get())
      if (!eq(next, valRef.current)) {
        valRef.current = next
        force(0)
      }
    }
    const off = src.subscribe(check)
    // The source may have changed between render and subscribe (the fixture fast-forwards synchronously).
    check()
    return off
  }, [src])
  return value
}
