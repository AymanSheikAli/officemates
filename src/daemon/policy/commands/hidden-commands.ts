// Commands inside the words of another command: $(..), <(..), ${x:-$(..)}, zsh file patterns that run code, and
// array subscripts, which some builtins evaluate even when they are quoted.

import { PLAIN_GLOB_GROUP } from '../shell/braces'
import { harvestSubs } from '../shell/parse'
import type { Piece } from '../shell/syntax'
import { add, cloneEnv } from '../state'
import { snippet, wordSet } from '../text'
import type { Env, State } from '../types'

export function analyzeNested(pieces: Piece[], env: Env, st: State): void {
  for (const p of pieces) {
    if (p.k === 'sub' || p.k === 'proc') {
      st.readOnly = false
      st.walker.script(p.script, cloneEnv(env), st, null)
    } else if (p.k === 'var' || p.k === 'arith') {
      // $((..)) and ${x:-$(..)} can run commands (array subscripts are evaluated too).
      if (p.k === 'arith' || p.subs.length) st.readOnly = false
      for (const s of p.subs) st.walker.script(s, cloneEnv(env), st, null)
      // zsh ${(e)x} and bash ${x@P} run the $(..) inside the value of x.
      if (p.k === 'var' && /^\([^)e]*e[^)]*\)|@P$/.test(p.op)) {
        st.readOnly = false
        add(st, `Runs the text of a variable as code (${snippet(p.raw, 30)})`)
      }
    } else if (p.k === 'glob') {
      st.readOnly = false
      // Qualifiers such as (e:'code':) and (+name) run code for every match, with any character as delimiter.
      if (!PLAIN_GLOB_GROUP.test(p.body) || (!p.body.includes('|') && /e(.).*\1/.test(p.body)))
        add(st, `Uses a zsh file pattern that can run code: ${snippet(p.raw, 40)}`)
    }
  }
}

/** Builtins that evaluate `name[subscript]` arguments: a $(..) in the subscript runs even when quoted. */
export const SUBSCRIPT_BUILTINS = wordSet(
  'let [[ (( test [ declare typeset local readonly export unset read printf print wait getopts mapfile readarray',
)

/** True when a command substitution stands inside [..]. */
function subscriptRuns(text: string): boolean {
  let open = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '[') open++
    else if (c === ']') open = Math.max(0, open - 1)
    else if (open && (c === '`' || (c === '$' && text[i + 1] === '('))) return true
  }
  return false
}

export function analyzeSubscripts(text: string, env: Env, st: State): void {
  if (!text.includes('[') || !subscriptRuns(text)) return
  st.readOnly = false
  for (const s of harvestSubs(text, st.depth + 1)) st.walker.script(s, cloneEnv(env), st, null)
}
