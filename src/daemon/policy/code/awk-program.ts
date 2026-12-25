// Reviews the text of an awk program: commands it starts, files it reads or writes, and the environment. The awk
// command line is read in programs/interpreters.ts.

import { checkReadTarget, checkWriteTarget } from '../files/access'
import { textWord } from '../shell/words'
import { add } from '../state'
import type { Env, State } from '../types'

/** A line of awk without the comment at its end. A # before a quote or slash may be text. */
function awkCommentless(line: string): string {
  const text = Math.max(line.lastIndexOf('"'), line.lastIndexOf('/')) + 1
  const at = line.indexOf('#', text)
  return at < 0 ? line : line.slice(0, at)
}

/** What an awk program does besides printing: commands, files it writes or reads, the environment. */
export function awkProgram(name: string, program: string, env: Env, st: State): void {
  const strings: string[] = []
  // Strings become "0", "1", .. and patterns /../ become //, so their text is not read as code.
  const code = program
    .replace(/^.*$/gm, awkCommentless)
    .replace(
      /"((?:[^"\\\n]|\\.)*)("?)|(^|[~(,{;!&|\n][ \t]*)\/(?:[^/\\\n]|\\.)+\//g,
      (all, text, closed, before) => {
        if (text === undefined) return `${before ?? ''}//`
        if (!closed) return all
        strings.push(text)
        return `"${strings.length - 1}"`
      },
    )
  if (
    /\bsystem\s*\(|\|&?\s*getline|\|&|@\s*\w+\s*\(|@\s*load\b|\bprintf?\b[^;}\n]{0,1000}?[^|\n]\|(?!\|)/.test(
      code,
    )
  ) {
    add(st, `Runs commands from an awk program (${name})`)
  }
  if (/\bENVIRON\b/.test(code))
    add(st, `Reads environment variables, which can contain secrets (${name} ENVIRON)`)
  const literal = (n: string | undefined) => textWord(strings[Number(n)] ?? '')
  for (const m of code.matchAll(/\bgetline\b[^;}\n<]{0,200}<\s*(?:"(\d+)")?/g))
    if (m[1]) checkReadTarget(literal(m[1]), env, st)
  for (const m of code.matchAll(/\bprintf?\b([^;}\n]*)/g)) {
    const target = awkOutput(m[1] ?? '')
    if (target === undefined) continue
    const file = /^\s*"(\d+)"\s*$/.exec(target)
    if (file) checkWriteTarget(literal(file[1]), env, st)
    else add(st, `Writes to a file named at run time by an awk program (${name})`)
  }
}

/** The expression after `>` or `>>` of a print statement; inside parentheses `>` compares. */
function awkOutput(statement: string): string | undefined {
  let depth = 0
  for (let i = 0; i < statement.length; i++) {
    const c = statement[i]
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (c === '>' && depth <= 0) return statement.slice(i).replace(/^>>?/, '')
  }
  return undefined
}
