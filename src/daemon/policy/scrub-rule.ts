// The shape of a scrubber rule, and the helper that makes one from a regular expression.
//
// Every rule must take time linear in the length of the text, whatever the text holds: agents and linked
// apps write it, and the process does nothing else meanwhile. A regular expression is quadratic when it can
// begin at many places and each time read far ahead before it fails, so whatever it repeats without a limit
// must not contain another possible beginning. `test/daemon/policy/scrub-speed.test.ts` times every rule.

export type Push = (start: number, end: number, kind: string) => void

export interface Rule {
  name: string
  /** Literal substrings of which at least one must occur for the rule to run (cheap pre-filter). */
  hints?: readonly string[]
  /** Hints are lowercase and checked against the lowercased text. */
  ci?: boolean
  find: (text: string, lower: () => string, push: Push) => void
}

// Characters around which there is no word boundary, for `notAfter`.
export const WORD_DASH = /[A-Za-z0-9_-]/
export const WORD = /[A-Za-z0-9_]/

interface RxOptions {
  hints?: readonly string[]
  ci?: boolean
  /** Redact only this capture group (needs the `d` flag on the regex). */
  group?: number
  /**
   * The character just before the match must not be one of these. Checked in code instead of a
   * leading regex lookbehind, which would be evaluated at every position and defeat V8's fast scan.
   */
  notAfter?: RegExp
  ok?: (value: string, m: RegExpExecArray) => boolean
}

export function rx(kind: string, re: RegExp, opts: RxOptions = {}, name = kind): Rule {
  return {
    name,
    hints: opts.hints,
    ci: opts.ci,
    find(text, _lower, push) {
      for (const m of text.matchAll(re)) {
        if (opts.notAfter && m.index > 0 && opts.notAfter.test(text[m.index - 1] ?? '')) continue
        const group = opts.group ?? 0
        const value = m[group]
        const start = group === 0 ? m.index : m.indices?.[group]?.[0]
        if (value === undefined || start === undefined) continue
        if (opts.ok && !opts.ok(value, m)) continue
        push(start, start + value.length, kind)
      }
    },
  }
}
