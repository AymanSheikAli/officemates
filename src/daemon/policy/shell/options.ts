// Splits the arguments of a command into options, their values and the rest. Which options take a value differs per
// program, so every caller says which ones do.

import type { XWord } from '../types'

export interface Flags {
  short: Set<string>
  long: Set<string>
  /** Long option values: --name=value or --name value (when listed as taking a value). */
  values: Map<string, string[]>
  positional: XWord[]
}

/**
 * Splits argv into flags and positionals. `withValue` lists options that consume a value, as
 * '-x' or '--name'. Short clusters (-rf) are split into letters.
 */
export function parseFlags(
  args: XWord[],
  withValue: ReadonlySet<string> = new Set(),
  stopAtFirstPositional = false,
): Flags {
  const f: Flags = { short: new Set(), long: new Set(), values: new Map(), positional: [] }
  const setVal = (k: string, v: string) => {
    const known = f.values.get(k)
    if (known) known.push(v)
    else f.values.set(k, [v])
  }
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const a = w.text
    if (a === '--') {
      f.positional.push(...args.slice(i + 1))
      break
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=')
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2)
      f.long.add(name)
      if (eq > 0) setVal(name, a.slice(eq + 1))
      else if (withValue.has(`--${name}`) && i + 1 < args.length) setVal(name, args[++i]?.text ?? '')
    } else if (a.startsWith('-') && a.length > 1 && !/^-\d+$/.test(a)) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k] ?? ''
        f.short.add(ch)
        if (withValue.has(`-${ch}`)) {
          const rest = a.slice(k + 1)
          if (rest) setVal(ch, rest)
          else if (i + 1 < args.length) setVal(ch, args[++i]?.text ?? '')
          break
        }
      }
    } else {
      f.positional.push(w)
      if (stopAtFirstPositional) {
        f.positional.push(...args.slice(i + 1))
        break
      }
    }
  }
  return f
}

/** Index of the first argument that is not an option (skipping values of `withValue` options). */
export function firstPositional(args: XWord[], withValue: ReadonlySet<string>): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (a === '--') return i + 1
    if (!a.startsWith('-') || a === '-') return i
    if (a.startsWith('--')) {
      if (!a.includes('=') && withValue.has(a)) i++
      continue
    }
    const last = `-${a[a.length - 1]}`
    if (
      a.length === 2
        ? withValue.has(a)
        : withValue.has(last) && ![...a.slice(1, -1)].some((c) => withValue.has(`-${c}`))
    ) {
      i++
    }
  }
  return args.length
}

export const has = (f: Flags, short: string, long?: string) =>
  f.short.has(short) || (long !== undefined && f.long.has(long))

/** GNU programs accept any unambiguous start of a long option: `sort --outp=x` is `sort --output=x`. */
export const abbreviates = (f: Flags, option: string) => [...f.long].some((x) => option.startsWith(x))

/** The values of an option under all its names: valuesOf(f, 'o', 'output'). */
export const valuesOf = (f: Flags, ...names: string[]): string[] =>
  names.flatMap((k) => f.values.get(k) ?? [])
