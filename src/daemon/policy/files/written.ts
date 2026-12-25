// Remembers the files a command writes, with their content when it is known, so that running one of them later is
// reviewed like the code it holds. Whether the write itself is allowed is decided in files/access.ts.

import { SCRIPT_CONTENT_MAX } from '../limits'
import type { Env, State } from '../types'
import { inProject, resolvePath, SAFE_DEVICES } from './paths'

/** Content worth remembering: a file too long to review in full counts as unknown, or its tail would hide. */
export const knownContent = (text: string): string | null => (text.length > SCRIPT_CONTENT_MAX ? null : text)

/** Records a file the command writes (for a later `sh file` in the same command and for the gate). */
export function noteWritten(abs: string, content: string | null, append: boolean, env: Env, st: State): void {
  const prev = env.written.get(abs)
  const text =
    content === null
      ? null
      : append
        ? prev === undefined
          ? null
          : prev === null
            ? null
            : prev + content
        : content
  const known = text === null ? null : knownContent(text)
  env.written.set(abs, known)
  st.writes.set(abs, known)
}

/** A download is also a write with unknown content, so that a later call that runs it is reviewed. */
export function noteFetched(path: string, env: Env, st: State): void {
  const abs = resolvePath(path, env.cwd, st.ctx)
  if (!abs || SAFE_DEVICES.test(abs)) return
  env.fetched.add(abs)
  noteWritten(abs, null, false, env, st)
}

/** Content of a file written in this conversation: undefined when it was not written, null when unknown. */
export function writtenContent(abs: string, env: Env, st: State): string | null | undefined {
  const here = env.written.get(abs)
  return here !== undefined ? here : st.ctx.written.get(abs)
}

/** Files written earlier in the conversation or in this command, latest state last. */
export function changedFiles(env: Env, st: State): Map<string, string | null> {
  if (!env.written.size) return new Map(st.ctx.written)
  const all = new Map(st.ctx.written)
  for (const [p, content] of env.written) {
    all.delete(p)
    all.set(p, content)
  }
  return all
}

/**
 * The checkout now holds files this conversation has not seen: later project code can load any of them.
 * Recorded as a write of the whole folder with unknown content.
 */
export function markCheckout(cwd: string | null, env: Env, st: State): void {
  const { ctx } = st
  noteWritten(cwd && !inProject(cwd, ctx) ? cwd : ctx.projectRoot, null, false, env, st)
}
