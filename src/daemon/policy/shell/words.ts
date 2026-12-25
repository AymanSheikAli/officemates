// Helpers for expanded words (XWord): building them from plain text, joining them, reading their text. Expanding
// words is done in expand.ts.

import type { XWord } from '../types'

export function blankWord(raw: string): XWord {
  return { text: '', dyn: false, glob: false, sub: false, proc: false, secretVars: [], raw }
}

/** A word whose text is known, for a path or code taken out of an option. */
export const textWord = (text: string): XWord => ({ ...blankWord(text), text })

export const words = (args: XWord[]) => args.map((a) => a.text)

export function joinArgs(args: XWord[]): XWord {
  return {
    ...blankWord(args.map((a) => a.raw).join(' ')),
    text: args.map((a) => a.text).join(' '),
    dyn: args.some((a) => a.dyn),
  }
}

export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}
