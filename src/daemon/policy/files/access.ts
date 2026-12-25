// Reviews one file that a command reads, writes, deletes or changes the permissions of. It adds a reason for secret
// files, settings and places outside the project, and notes private reads (taint).

import { add, addTaint } from '../state'
import { snippet } from '../text'
import type { Env, State, XWord } from '../types'
import { CONTROLS, controlReason, runsLaterReason } from './control-files'
import { display, inProject, isPublicSystemPath, isTempPath, resolvePath, SAFE_DEVICES } from './paths'
import { isSecretPath } from './secrets'
import { noteWritten, writtenContent } from './written'

/**
 * Records the first read of private data: a secret file anywhere (the project's own .env included, even
 * once the operator approved reading it), or any file outside the project other than temp files and
 * installed system software (/proc, /etc, /srv, /var, /root and other homes all count).
 */
export function noteRead(abs: string, st: State): void {
  if (st.taint) return
  const { ctx } = st
  if (isSecretPath(abs, false)) {
    addTaint(st, `reads secret file ${display(abs, ctx)}`)
    return
  }
  if (abs === ctx.home || inProject(abs, ctx) || isTempPath(abs) || isPublicSystemPath(abs)) return
  addTaint(st, `reads ${display(abs, ctx)}, outside the project`)
}

/**
 * Secret, control and run-later files are named as such (several can apply); anything else outside the
 * project is an outside write.
 */
export function reportWrite(abs: string, glob: boolean, st: State): void {
  const { ctx } = st
  const secret = isSecretPath(abs, glob)
  const control = controlReason(abs, ctx)
  if (secret) add(st, `Writes secret file ${display(abs, ctx)}`)
  if (control) add(st, `Changes ${display(abs, ctx)}, ${control}`)
  const later = control || isTempPath(abs) ? undefined : runsLaterReason(abs)
  if (later) add(st, `Changes ${display(abs, ctx)}, ${later}`)
  if (!secret && !control && !inProject(abs, ctx) && !isTempPath(abs)) {
    add(st, `Writes outside the project: ${display(abs, ctx)}`)
  }
}

export function checkReadTarget(t: XWord, env: Env, st: State): void {
  if (t.dyn) return
  const abs = resolvePath(t.text, env.cwd, st.ctx)
  if (!abs) return
  if (/^\/dev\/(?:tcp|udp)\//.test(abs)) add(st, 'Opens a network connection through /dev/tcp')
  else {
    if (isSecretPath(abs, t.glob)) add(st, `Reads secret file ${display(abs, st.ctx)}`)
    noteRead(abs, st)
  }
}

export function checkWriteTarget(t: XWord, env: Env, st: State, record = true): void {
  const { ctx } = st
  if (record && !t.dyn && !t.proc) {
    const abs = resolvePath(t.text, env.cwd, ctx)
    if (abs && !SAFE_DEVICES.test(abs)) noteWritten(abs, null, false, env, st)
  }
  if (t.dyn && !t.proc) {
    add(st, `Writes to a path computed at run time (${snippet(t.raw, 40)})`)
    return
  }
  if (t.proc) return
  const abs = resolvePath(t.text, env.cwd, ctx)
  if (!abs) {
    add(st, `Writes to a path that cannot be resolved (${snippet(t.raw, 40)})`)
    return
  }
  if (SAFE_DEVICES.test(abs)) return
  if (/^\/dev\/(?:tcp|udp)\//.test(abs)) {
    add(st, 'Opens a network connection through /dev/tcp')
    return
  }
  if (abs.startsWith('/dev/')) {
    add(st, `Writes to device ${abs}`)
    return
  }
  reportWrite(abs, t.glob, st)
}

/** Reports the files a command deletes, all files of the project in one reason. */
export function checkDeletes(targets: XWord[], env: Env, st: State, verb: string): void {
  const project: string[] = []
  for (const t of targets) {
    const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
    if (t.dyn) add(st, `Deletes a path computed at run time (${verb})`)
    else if (!abs) add(st, `Deletes a path that cannot be resolved (${verb})`)
    else if (!inProject(abs, st.ctx)) {
      if (!isTempPath(abs)) add(st, `Deletes outside the project: ${display(abs, st.ctx)}`)
    } else if (controlReason(abs, st.ctx) === CONTROLS)
      add(st, `Deletes ${display(abs, st.ctx)}, ${CONTROLS}`)
    else if (!isScratchFile(t, env, st)) project.push(display(abs, st.ctx))
  }
  if (project.length) add(st, `Deletes ${snippet(project.join(', '), 80)} from the project (${verb})`)
}

/**
 * A temporary file, or one this conversation wrote as a whole: nobody loses work when it goes. A file that was only
 * edited here, or that a program made, may hold more than what the conversation put there.
 */
export function isScratchFile(t: XWord, env: Env, st: State): boolean {
  const abs = t.dyn || t.glob ? null : resolvePath(t.text, env.cwd, st.ctx)
  return abs !== null && (isTempPath(abs) || typeof writtenContent(abs, env, st) === 'string')
}

export function checkPermTarget(t: XWord, env: Env, st: State, verb: string): void {
  if (t.dyn) return
  const abs = resolvePath(t.text, env.cwd, st.ctx)
  if (abs && !inProject(abs, st.ctx) && !isTempPath(abs)) {
    add(st, `Changes permissions outside the project: ${display(abs, st.ctx)} (${verb})`)
  }
}

/** The first path that is outside the project or holds agent and shell settings. */
export function outsideRoot(paths: XWord[], env: Env, st: State): string | undefined {
  for (const w of paths) {
    const abs = w.dyn ? null : resolvePath(w.text, env.cwd, st.ctx)
    if (!abs) continue
    if ((!inProject(abs, st.ctx) && !isTempPath(abs)) || controlReason(abs, st.ctx) === CONTROLS) return abs
  }
  return undefined
}
