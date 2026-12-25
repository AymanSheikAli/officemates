// Variables a command sets or uses: assignments are remembered for later words, and secret variables are reported.
// Which variables make other programs behave differently is in rules/variables.ts.

import { isSecretVarName } from '../files/secrets'
import { variableRules } from '../rules/variables'
import type { RawWord } from '../shell/syntax'
import { add, addTaint } from '../state'
import type { Env, State, XWord } from '../types'

export const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/

/** `list[1]=x`, `list[$i]=x`: the name of the list, and the value. */
export function elementAssignment(w: RawWord): { name: string; value: RawWord } | undefined {
  const open = /^([A-Za-z_]\w*)\[/.exec(w.pieces[0]?.k === 'lit' ? w.pieces[0].s : '')
  if (!open?.[1]) return undefined
  const at = w.pieces.findIndex((p) => p.k === 'lit' && !p.q && /\]\+?=/.test(p.s))
  const last = w.pieces[at]
  if (last?.k !== 'lit') return undefined
  const s = last.s.replace(/^[^\]]*\]\+?=/, '')
  return {
    name: open[1],
    value: { pieces: [{ k: 'lit', s, q: true }, ...w.pieces.slice(at + 1)], raw: w.raw },
  }
}
/** IFS changes how unquoted expansions split, which can assemble a command from one string. */
export function noteIfs(name: string, value: XWord | undefined, env: Env): void {
  if (name !== 'IFS') return
  env.ifs = !value || value.dyn ? null : value.text
}

export function persistAssignment(w: XWord, env: Env, st: State): void {
  const m = ASSIGNMENT.exec(w.text)
  if (!m?.[1]) return
  const value: XWord = { ...w, text: w.text.slice(m[0].length) }
  variableRules(m[1], value, env, st)
  if (w.dyn) env.vars.delete(m[1])
  else env.vars.set(m[1], value.text)
  noteIfs(m[1], value, env)
}

/** A secret variable's value reaches the command (and the conversation, when it is printed). */
export function secretVarUse(st: State, name: string): void {
  add(st, `Uses secret variable $${name}`)
  addTaint(st, `uses secret variable $${name}`)
}

/** Variables expanded inside an unquoted here-document (`cat <<EOF` ... `$TOKEN` ... `EOF`). */
export function heredocVars(body: string, st: State): void {
  for (const m of body.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    st.readOnly = false
    if (m[1] && isSecretVarName(m[1])) secretVarUse(st, m[1])
  }
}
