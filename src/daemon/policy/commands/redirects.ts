// Redirections: the files they read or write, and whether a command with them still only reads. What the command
// itself does with its input is not decided here.

import { checkReadTarget, checkWriteTarget } from '../files/access'
import { resolvePath, SAFE_DEVICES } from '../files/paths'
import { noteWritten } from '../files/written'
import { isDescriptor, redirectTargets, writesOutput } from '../shell/expand'
import type { Redirect, SimpleCmd } from '../shell/syntax'
import type { Env, State } from '../types'

/**
 * Redirections a read-only command may have: reading a file, here-documents and here-strings (plain data),
 * duplicating or closing descriptors, and output to /dev/null or the terminal. Any other target is a write.
 */
export function readOnlyRedirects(redirects: Redirect[], env: Env, st: State): void {
  for (const r of redirects) {
    if (r.heredoc || r.op === '<<<') continue
    if (!r.target) {
      st.readOnly = false
      continue
    }
    for (const t of redirectTargets(r, env, st)) {
      if (t.dyn || t.sub || t.proc) st.readOnly = false
      else if ((r.op === '<&' || r.op === '>&') && isDescriptor(t)) continue
      else if (r.op === '<' && (r.fd === '' || r.fd === '0')) continue
      else if (/^&?>>?$/.test(r.op)) {
        const abs = resolvePath(t.text, env.cwd, st.ctx)
        if (!abs || !SAFE_DEVICES.test(abs) || abs === '/dev/stdin') st.readOnly = false
      } else st.readOnly = false
    }
  }
}

/** stdout redirects record the file as written, with the text when the command's output is known. */
export function noteRedirectWrites(node: SimpleCmd, env: Env, st: State, output: string | undefined): void {
  for (const r of node.redirects) {
    if (!writesOutput(r)) continue
    for (const t of redirectTargets(r, env, st)) {
      if (t.dyn || t.proc || (r.op === '>&' && isDescriptor(t))) continue
      const abs = resolvePath(t.text, env.cwd, st.ctx)
      if (!abs || SAFE_DEVICES.test(abs)) continue
      noteWritten(abs, output ?? null, r.op === '>>' || r.op === '&>>', env, st)
    }
  }
}

export function checkRedirects(redirects: Redirect[], env: Env, st: State): void {
  for (const r of redirects) {
    if (r.heredoc || r.op === '<<<' || !r.target) continue
    for (const t of redirectTargets(r, env, st)) {
      if ((r.op === '<&' || r.op === '>&') && isDescriptor(t)) continue
      if (r.op === '<' || r.op === '<>') checkReadTarget(t, env, st)
      // Redirect writes are recorded (with the text when known) by noteRedirectWrites.
      if (r.op !== '<') checkWriteTarget(t, env, st, false)
    }
  }
}
