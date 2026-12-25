// Rules for cp, mv, ln and install, and the check that other copying programs share: which files land where.
// Copies to other machines are in network.ts.

import { posix } from 'node:path'
import { checkWriteTarget, isScratchFile, reportWrite } from '../files/access'
import { CONTROLS, controlReason } from '../files/control-files'
import { coversSession, display, inProject, isTempPath, resolvePath, SAFE_DEVICES } from '../files/paths'
import { noteWritten } from '../files/written'
import { type Flags, has, parseFlags, valuesOf } from '../shell/options'
import { textWord } from '../shell/words'
import { add } from '../state'
import { setOf } from '../text'
import type { Call, Env, RuleTable, State, XWord } from '../types'

export const COPY_RULES: RuleTable = [['cp mv install ln ditto', copyRules]]

function copyRules({ name, args, env, st }: Call): void {
  const f = parseFlags(
    args,
    setOf('-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group'),
  )
  const targetDir = valuesOf(f, 't', 'target-directory')[0]
  if (name === 'ln' || (name === 'cp' && (has(f, 's', 'symbolic-link') || has(f, 'l', 'link')))) {
    linkRules(f, targetDir, env, st)
    if (f.positional.length === 1 && targetDir === undefined) copiesInto('.', f.positional, name, env, st)
  }
  if (targetDir !== undefined) {
    checkWriteTarget(textWord(targetDir), env, st)
    copiesInto(targetDir, f.positional, name, env, st)
    if (name === 'mv') movesAway(f.positional, textWord(targetDir), env, st)
    return
  }
  if (f.positional.length < 2) return
  const dest = f.positional[f.positional.length - 1]
  if (!dest) return
  const covers = !dest.dyn && coversSession(dest.text, env, st)
  // Copying one file into the project folder is a write of that file, not of the whole folder.
  checkWriteTarget(dest, env, st, !covers)
  if (covers || (!dest.dyn && (f.positional.length > 2 || /\/\.{0,2}$/.test(dest.text)))) {
    copiesInto(dest.text, f.positional.slice(0, -1), name, env, st)
  }
  if (name === 'mv') movesAway(f.positional.slice(0, -1), dest, env, st)
}

/** The files that mv takes away from where they were. A file that leaves the project is gone from it. */
function movesAway(sources: XWord[], dest: XWord, env: Env, st: State): void {
  const { ctx } = st
  const to = dest.dyn ? null : resolvePath(dest.text, env.cwd, ctx)
  for (const src of sources) {
    const abs = src.dyn ? null : resolvePath(src.text, env.cwd, ctx)
    if (!abs) continue
    if (!inProject(abs, ctx)) {
      if (!isTempPath(abs)) add(st, `Moves files away from outside the project: ${display(abs, ctx)}`)
    } else if (controlReason(abs, ctx) === CONTROLS) add(st, `Moves ${display(abs, ctx)}, ${CONTROLS}`)
    else if (to && !inProject(to, ctx) && !isScratchFile(src, env, st))
      add(st, `Moves ${display(abs, ctx)} out of the project (mv)`)
  }
}

/** Later writes through a link change the file it points to, wherever that is. */
function linkRules(f: Flags, targetDir: string | undefined, env: Env, st: State): void {
  const { ctx } = st
  const several = targetDir !== undefined || f.positional.length < 2
  const dest = targetDir ?? (several ? '.' : (f.positional[f.positional.length - 1]?.text ?? '.'))
  // A relative symbolic link starts from the folder that holds the link.
  const folder = several || /(?:^|\/)\.{0,2}$/.test(dest) ? dest : posix.dirname(dest)
  const from =
    has(f, 's', 'symbolic') || f.long.has('symbolic-link') ? resolvePath(folder, env.cwd, ctx) : env.cwd
  for (const src of several ? f.positional : f.positional.slice(0, -1)) {
    const abs = src.dyn ? null : resolvePath(src.text, from, ctx)
    if (!abs) add(st, 'Links to a path only known at run time, so later changes could land anywhere (ln)')
    else if (!inProject(abs, ctx) && !isTempPath(abs))
      add(st, `Links to ${display(abs, ctx)} outside the project, so later changes land there (ln)`)
    else if (controlReason(abs, ctx) === CONTROLS) add(st, `Links to ${display(abs, ctx)}, ${CONTROLS} (ln)`)
  }
}

/** `cp /tmp/x/CLAUDE.md .` writes ./CLAUDE.md, and `cp -r /tmp/x/. .` whatever that folder holds. */
export function copiesInto(dir: string, sources: XWord[], how: string, env: Env, st: State): void {
  for (const src of sources) {
    const base = src.dyn ? '' : posix.basename(src.text)
    const abs = resolvePath(posix.join(dir, base), env.cwd, st.ctx)
    if (/^\.{0,2}$/.test(base) || (base === '*' && !src.dyn) || src.text.endsWith('/')) {
      if (coversSession(dir, env, st)) {
        const what = src.dyn ? 'files only known at run time into' : 'a whole folder over'
        add(st, `Copies ${what} the project folder (${how})`)
      }
      const folder = resolvePath(dir, env.cwd, st.ctx)
      if (folder) noteWritten(folder, null, false, env, st)
    } else if (abs && !src.dyn && !SAFE_DEVICES.test(abs)) {
      reportWrite(abs, src.glob, st)
      noteWritten(abs, null, false, env, st)
    }
  }
}
