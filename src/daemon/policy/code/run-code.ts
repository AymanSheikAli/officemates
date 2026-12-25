// Reviews code that is about to run from a file or from standard input. A file with known content is reviewed in its
// own language; one that was downloaded, or written with content nobody saw, is reported.

import { posix } from 'node:path'
import { display, inProject, isInstalledSoftware, resolvePath, SAFE_DEVICES } from '../files/paths'
import { extOf } from '../files/secrets'
import { writtenContent } from '../files/written'
import { MAX_DEPTH, SCRIPT_CONTENT_MAX } from '../limits'
import { SCRIPT_LANG } from '../programs/interpreters'
import { parseShell } from '../shell/parse'
import { textWord } from '../shell/words'
import { add, newEnv, newState } from '../state'
import type { CmdInfo, Env, IO, RunLang, State, XWord } from '../types'
import { awkProgram } from './awk-program'
import { codePathChecks, inlineCodeRules } from './inline-code'

/**
 * A script or binary is about to run: one this same command downloaded or wrote, one written earlier in a
 * colleague-influenced turn, or one from outside the project. Known content is reviewed like the code it is; unknown
 * content is risky.
 */
export function checkRunsFetched(
  w: XWord | undefined,
  env: Env,
  st: State,
  via: string,
  lang: RunLang = 'auto',
): void {
  if (!w || w.dyn) return
  const abs = resolvePath(w.text, env.cwd, st.ctx)
  if (abs) checkRunsPath(abs, env, st, via, lang)
}

export function checkRunsPath(abs: string, env: Env, st: State, via: string, lang: RunLang): void {
  if (env.fetched.has(abs)) {
    add(st, `Runs a file it just downloaded (${via})`)
    return
  }
  const content = writtenContent(abs, env, st)
  if (content === undefined) {
    outsideCode(abs, via, st)
    return
  }
  const shown = display(abs, st.ctx)
  if (content === null) {
    add(st, `Runs ${shown}, which was written in this turn and cannot be reviewed (${via})`)
    return
  }
  st.ran.add(abs)
  const inner = reviewCode(content, lang, abs, env, st)
  for (const r of inner.slice(0, 3)) add(st, `Runs ${shown}, written in this turn: ${r}`)
}

/** Code that is neither in the project nor installed on this computer: nobody here knows what it does. */
export function outsideCode(abs: string, via: string, st: State): void {
  // A session that was started in the home folder has that folder for a project, though not all that is in it.
  if (abs === st.ctx.projectRoot || inProject(abs, st.ctx)) return
  if (SAFE_DEVICES.test(abs) || isInstalledSoftware(abs, st.ctx)) return
  add(st, `Runs code from outside the project: ${display(abs, st.ctx)} (${via})`)
}

/** Language of a script by its shebang or extension; anything else runs as shell. */
function codeLang(code: string, path: string): RunLang {
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(code)
  const interp = shebang
    ? posix.basename(shebang[1] === '/usr/bin/env' ? (shebang[2] ?? '') : (shebang[1] ?? ''))
    : ''
  const ext = extOf(posix.basename(path)).toLowerCase()
  if (/^python/.test(interp) || ext === '.py') return 'Python'
  if (/^(?:node|deno|bun)/.test(interp) || /^\.(?:[cm]?[jt]s|[jt]sx)$/.test(ext)) return 'JavaScript'
  if (/^perl/.test(interp) || ext === '.pl') return 'Perl'
  if (/^ruby/.test(interp) || ext === '.rb') return 'Ruby'
  if (/^php/.test(interp) || ext === '.php') return 'PHP'
  return 'shell'
}

/** Reasons a piece of code would be risky to run, judged by its language (shebang or extension). */
function reviewCode(code: string, lang: RunLang, path: string, env: Env, st: State): string[] {
  const own = codeLang(code, path)
  const l = lang === 'auto' ? own : lang
  if (st.depth >= MAX_DEPTH) return ['it is nested too deeply to review']
  const inner: State = { ...newState(st.ctx, st.walker), depth: st.depth + 1, background: st.background }
  // A file reviewed as another language than its own may still do harm when its own tools load it.
  inner.scripts = own === l ? new Set([...st.scripts, path]) : st.scripts
  const sub = newEnv(env.cwd)
  if (l === 'shell') st.walker.script(parseShell(code.slice(0, SCRIPT_CONTENT_MAX), 1), sub, inner, null)
  else if (l === 'awk') awkProgram('awk', code.slice(0, SCRIPT_CONTENT_MAX), sub, inner)
  else if (l === 'Python' || l === 'JavaScript')
    inlineCodeRules(l, textWord(code.slice(0, SCRIPT_CONTENT_MAX)), sub, inner)
  else {
    const spec = Object.values(SCRIPT_LANG).find((x) => x.label === l)
    if (spec?.risky.test(code))
      add(inner, `${spec.label} code that can run commands, delete files or use the network`)
    codePathChecks(code.slice(0, SCRIPT_CONTENT_MAX), l, sub, inner)
  }
  return inner.reasons
}

/** Code arriving on stdin from a pipe or a process substitution. Returns true when handled. */
export function stdinRuns(name: string, io: IO, st: State): boolean {
  if (io.piped) pipeIntoInterpreter(name, io, st)
  else if (io.stdinProc) add(st, `Runs code from a process substitution (${name})`)
  else return false
  return true
}

function pipeIntoInterpreter(name: string, io: IO, st: State): void {
  const sources = io.prev.filter((p): p is CmdInfo => !!p)
  if (sources.some((p) => p.downloads)) add(st, `Pipes downloaded content into ${name} to run it`)
  else if (sources.some((p) => p.decodes)) add(st, `Decodes hidden text and runs it with ${name}`)
  else add(st, `Pipes text into ${name} to run it as code`)
}

export const isStdinPath = (file: string) => file === '-' || /^\/dev\/(?:stdin|fd\/\d+)$/.test(file)

/** `awk -f x`, `make -f x`, `sed -f x`: a program read from a file, or from standard input when it is `-`. */
export function checkProgramFile(file: string, name: string, env: Env, st: State, io: IO): void {
  if (!isStdinPath(file)) {
    const abs = resolvePath(file, env.cwd, st.ctx)
    if (!abs || !/awk$/.test(name)) return
    checkRunsPath(abs, env, st, name, 'awk')
    // awk reads files and variables this review does not follow, so a changed program still counts as changed.
    st.ran.delete(abs)
    return
  }
  if (stdinRuns(name, io, st)) return
  if (io.stdinText === undefined || !/(?:awk|sed)$/.test(name))
    add(st, `Runs instructions from standard input that are not checked here (${name} -f)`)
}
