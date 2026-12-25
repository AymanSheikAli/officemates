// Walks through a parsed command line: every pipeline, group and command, keeping track of variables, the working
// directory and what flows through the pipes. The words of each command go to commands/argv.ts.

import { resolvePath } from '../files/paths'
import { noteFetched } from '../files/written'
import { COMMAND_MAX, MAX_DEPTH } from '../limits'
import { variableRules } from '../rules/variables'
import { expandWords, isDescriptor, joinWord, redirectTargets, writesOutput } from '../shell/expand'
import { parseShell } from '../shell/parse'
import { knownOutput } from '../shell/printed-text'
import type { RawWord, Script, SimpleCmd } from '../shell/syntax'
import { add, cloneEnv, newEnv } from '../state'
import type { CmdInfo, Env, IO, State, Walker, XWord } from '../types'
import { analyzeArgv, KEYWORDS_SKIP } from './argv'
import { analyzeNested, analyzeSubscripts } from './hidden-commands'
import { checkRedirects, noteRedirectWrites, readOnlyRedirects } from './redirects'
import { ASSIGNMENT, elementAssignment, heredocVars, noteIfs, secretVarUse } from './variables'

export function analyzeCommandString(command: string, st: State): void {
  let src = command
  if (src.length > COMMAND_MAX) {
    add(st, 'Command is too long to review fully')
    src = src.slice(0, COMMAND_MAX)
  }
  if (definesFunctions(src)) st.functions = true
  if (/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/.test(src)) add(st, 'Looks like a fork bomb')
  const env = newEnv(st.ctx.cwd)
  analyzeScript(parseShell(src), env, st, null)
}

/** Function bodies have their own $1, so arguments are not followed when the text defines any. */
const definesFunctions = (code: string) => /\(\s{0,20}\)|\bfunction\b/.test(code)

function analyzeShellString(
  code: XWord | undefined,
  env: Env,
  st: State,
  via: string,
  params?: XWord[],
): void {
  if (!code) return
  if (code.dyn || code.param) {
    add(st, `Runs a shell command built at run time (${via})`)
    return
  }
  if (st.depth >= MAX_DEPTH) {
    add(st, 'Command is nested too deeply to review')
    return
  }
  st.depth++
  try {
    const inner = cloneEnv(env)
    if (definesFunctions(code.text)) delete inner.params
    else if (params) inner.params = params
    analyzeScript(parseShell(code.text, 1), inner, st, null)
  } finally {
    st.depth--
  }
}

function analyzeScript(script: Script, env: Env, st: State, inherited: (CmdInfo | null)[] | null): void {
  if (script.deep) add(st, 'Command is nested too deeply to review')
  if (script.malformed) add(st, 'Command could not be fully parsed')
  if (script.deep || script.malformed) st.readOnly = false
  if (script.background) {
    st.background = true
    st.readOnly = false
  }
  for (const pl of script.pipelines) {
    const multi = pl.nodes.length > 1
    const infos: (CmdInfo | null)[] = []
    pl.nodes.forEach((node, k) => {
      const e = multi ? cloneEnv(env) : env
      const piped = k > 0 || inherited !== null
      const prev = k > 0 ? infos : (inherited ?? [])
      if (node.t === 'group') {
        analyzeScript(node.body, cloneEnv(e), st, piped ? prev : null)
        checkRedirects(node.redirects, e, st)
        readOnlyRedirects(node.redirects, e, st)
        infos.push(null)
      } else infos.push(analyzeCmd(node, e, st, { piped, prev }))
    })
  }
}

function analyzeCmd(
  node: SimpleCmd,
  env: Env,
  st: State,
  pio: { piped: boolean; prev: (CmdInfo | null)[] },
): CmdInfo | null {
  for (const w of node.words) analyzeNested(w.pieces, env, st)
  const io: IO = { ...pio, ...readStdin(node, env, st) }
  // `do x=1`, `{ LD_PRELOAD=./x cmd; }`: assignments may follow a keyword.
  let lead = 0
  while (KEYWORDS_SKIP.has(node.words[lead]?.raw ?? '') && node.words[lead]?.raw !== 'coproc') lead++
  const assigns = leadingAssignments(node.words.slice(lead), env, st)
  const command = node.words.slice(lead + assigns.length)
  const words = expandWords([...node.words.slice(0, lead), ...command], env, st)
  checkRedirects(node.redirects, env, st)
  readOnlyRedirects(node.redirects, env, st)
  if (!words.length || (assigns.length > 0 && command.every((w) => w.raw === '}'))) {
    st.readOnly = false
    keepVariables(assigns, env)
    noteRedirectWrites(node, env, st, undefined)
    return null
  }
  const info = analyzeArgv(words, env, st, io)
  if (info?.downloads) noteDownloads(node, env, st)
  else noteRedirectWrites(node, env, st, info ? knownOutput(info, io) : undefined)
  return info
}

/** What the command reads from its standard input when that is redirected: the text, the file or a process. */
function readStdin(node: SimpleCmd, env: Env, st: State): Pick<IO, 'stdinText' | 'stdinProc' | 'stdinFile'> {
  const stdin: Pick<IO, 'stdinText' | 'stdinProc' | 'stdinFile'> = {}
  for (const r of node.redirects) {
    if (r.target) analyzeNested(r.target.pieces, env, st)
    if (r.op === '<' && r.target?.pieces[0]?.k === 'proc') stdin.stdinProc = true
    else if (r.op === '<' && r.target && (r.fd === '' || r.fd === '0')) {
      const t = joinWord(r.target, env, st)
      const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
      if (abs) stdin.stdinFile = abs
    }
    if (r.heredoc) {
      if (r.heredoc.subs.length) st.readOnly = false
      for (const s of r.heredoc.subs) analyzeScript(s, cloneEnv(env), st, null)
      if (r.heredoc.expand) heredocVars(r.heredoc.body, st)
      stdin.stdinText = r.heredoc.body
    } else if (r.op === '<<<' && r.target) stdin.stdinText = joinWord(r.target, env, st).text
  }
  return stdin
}

type Assignment = [name: string, value: XWord]

/** The assignments in front of a command: X=1 list[2]=y cmd. */
function leadingAssignments(words: RawWord[], env: Env, st: State): Assignment[] {
  const assigns: Assignment[] = []
  for (const w of words) {
    const first = w.pieces[0]
    if (first?.k !== 'lit' || first.q) break
    const m = ASSIGNMENT.exec(first.s)
    const element = m ? undefined : elementAssignment(w)
    const name = m?.[1] ?? element?.name
    if (!name) break
    const rest: RawWord = element?.value ?? {
      pieces: [{ k: 'lit', s: first.s.slice(m?.[0].length), q: true }, ...w.pieces.slice(1)],
      raw: w.raw,
    }
    const value = joinWord(rest, env, st)
    if (element) analyzeSubscripts(w.raw, env, st)
    // Setting one element leaves the rest of the list as it was, so the whole is no longer known.
    assigns.push([name, element ? { ...value, dyn: true } : value])
    st.readOnly = false
    variableRules(name, value, env, st)
    analyzeSubscripts(value.text, env, st)
    for (const v of value.secretVars) secretVarUse(st, v)
  }
  return assigns
}

/** Assignments without a command change the shell itself. */
function keepVariables(assigns: Assignment[], env: Env): void {
  for (const [name, value] of assigns) {
    // PID=$! keeps standing for this command's own background job (kill $PID).
    if (value.dyn && value.text !== '$!') env.vars.delete(name)
    else env.vars.set(name, value.text)
    noteIfs(name, value, env)
  }
}

/** curl .. > file: the file holds something from the network. */
function noteDownloads(node: SimpleCmd, env: Env, st: State): void {
  for (const r of node.redirects) {
    if (!writesOutput(r)) continue
    for (const t of redirectTargets(r, env, st)) if (!t.dyn && !isDescriptor(t)) noteFetched(t.text, env, st)
  }
}

/** What the rules use to review a command inside a command. */
export const walker: Walker = { argv: analyzeArgv, script: analyzeScript, shellText: analyzeShellString }
