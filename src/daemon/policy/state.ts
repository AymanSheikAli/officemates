// The notes of one review: reasons, the first private read (taint) and the shell environment as far as it is
// known. These helpers only write notes down; the modules that call them decide what is risky.

import { REASON_MAX } from './limits'
import { scrub } from './scrub'
import { clip } from './text'
import type { Ctx, Env, State, Walker } from './types'

export function add(st: State, reason: string): void {
  if (!st.reasons.includes(reason)) st.reasons.push(reason)
}

/** Records the first private read of the call (see Classification.taint). */
export function addTaint(st: State, taint: string): void {
  if (!st.taint) st.taint = clip(scrub(taint).text, REASON_MAX)
}

export function newState(ctx: Ctx, walker: Walker): State {
  return {
    ctx,
    walker,
    reasons: [],
    depth: 0,
    writes: new Map(),
    readOnly: true,
    background: false,
    ran: new Set(),
    scripts: new Set(),
  }
}

export const cloneEnv = (e: Env): Env => ({
  cwd: e.cwd,
  vars: new Map(e.vars),
  fetched: new Set(e.fetched),
  written: e.written,
  remotes: e.remotes,
  ...(e.params ? { params: e.params } : {}),
  ...(e.ifs !== undefined ? { ifs: e.ifs } : {}),
})

/** What a script knows when it starts: only the working directory. */
export const newEnv = (cwd: string | null): Env => ({
  cwd,
  vars: new Map(),
  fetched: new Set(),
  written: new Map(),
  remotes: new Set(),
})
