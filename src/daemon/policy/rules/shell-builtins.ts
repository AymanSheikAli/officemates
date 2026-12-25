// Rules for the shells themselves and their builtins. Some only update what is known (cd, set, export); others run
// text as code (eval, source, trap, sh -c), which is reviewed like any other command.

import { checkRunsFetched, checkRunsPath, stdinRuns } from '../code/run-code'
import { persistAssignment } from '../commands/variables'
import { resolvePath } from '../files/paths'
import { shellInvocation } from '../programs/interpreters'
import { SHELLS } from '../programs/names'
import { parseFlags } from '../shell/options'
import { parseShell } from '../shell/parse'
import { joinArgs } from '../shell/words'
import { add, cloneEnv } from '../state'
import type { Call, RuleTable } from '../types'

export const SHELL_RULES: RuleTable = [
  ['eval', evalRules],
  ['set', setRules],
  ['shift', shiftRules],
  ['export', exportRules],
  ['declare typeset local readonly', declareRules],
  ['cd pushd', cdRules],
  ['popd', popdRules],
  ['alias', aliasRules],
  ['trap', trapRules],
  ['source .', sourceRules],
  [SHELLS, shellRules],
  ['busybox toybox', shellRules],
]

function evalRules({ args, env, st }: Call): void {
  add(st, 'Runs a string as a command (eval)')
  if (args.length) st.walker.shellText(joinArgs(args), env, st, 'eval')
}

function setRules({ args, a, env, st }: Call): void {
  if (a.length === 0) add(st, 'Prints environment variables, which can contain secrets')
  const dashes = a.indexOf('--')
  const from = dashes >= 0 ? dashes + 1 : a[0] && !/^[-+]/.test(a[0]) ? 0 : -1
  if (from < 0) return
  if (st.functions) delete env.params
  else env.params = args.slice(from)
}

function shiftRules({ a, env }: Call): void {
  if (env.params) env.params = env.params.slice(Number(a[0] ?? 1) || 1)
}

function exportRules({ args, a, env, st }: Call): void {
  if (a.length === 0 || (a.length === 1 && a[0] === '-p'))
    add(st, 'Prints environment variables, which can contain secrets')
  else for (const w of args) persistAssignment(w, env, st)
}

function declareRules({ name, args, a, env, st }: Call): void {
  if (name !== 'local' && (a.length === 0 || a.every((x) => /^[-+][a-zA-Z]+$/.test(x) && /[px]/.test(x)))) {
    add(st, 'Prints environment variables, which can contain secrets')
  }
  for (const w of args) if (!w.text.startsWith('-')) persistAssignment(w, env, st)
}

function cdRules({ args, env, st }: Call): void {
  const target = parseFlags(args).positional[0]
  if (!target) env.cwd = st.ctx.home
  else if (target.dyn || target.text === '-') env.cwd = null
  else env.cwd = resolvePath(target.text, env.cwd, st.ctx)
}

function popdRules({ env }: Call): void {
  env.cwd = null
}

function aliasRules({ args, env, st }: Call): void {
  for (const w of args) {
    const eq = w.text.indexOf('=')
    if (eq > 0) st.walker.shellText({ ...w, text: w.text.slice(eq + 1) }, env, st, 'alias')
  }
}

function trapRules({ args, a, env, st }: Call): void {
  if (args[0] && !/^-[lp]$/.test(a[0] ?? '')) st.walker.shellText(args[0], env, st, 'trap')
}

function sourceRules({ name, args, env, st, io }: Call): void {
  const file = args[0]
  if (file?.proc) add(st, `Runs code from a process substitution (${name})`)
  else if (file && file.text !== '/dev/stdin' && file.text !== '-')
    checkRunsFetched(file, env, st, name, 'shell')
  else if (!stdinRuns(name, io, st) && io.stdinText !== undefined) {
    st.walker.script(parseShell(io.stdinText, 1), cloneEnv(env), st, null)
  } else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, 'shell')
}

function shellRules({ name, args, env, st, io }: Call): void {
  if (name === 'busybox' || name === 'toybox') {
    if (args.length) st.walker.argv(args, env, st, io)
    return
  }
  const { code, codeArgs, script, startup } = shellInvocation(args)
  if (startup) checkRunsFetched(startup, env, st, name, 'shell')
  if (code) {
    const inner = cloneEnv(env)
    if (codeArgs?.[0]) inner.vars.set('0', codeArgs[0].text)
    st.walker.shellText(code, inner, st, `${name} -c`, codeArgs?.slice(1) ?? [])
    return
  }
  if (script?.proc) {
    add(st, `Runs code from a process substitution (${name})`)
    return
  }
  if (script && script.text !== '-' && script.text !== '/dev/stdin') {
    checkRunsFetched(script, env, st, name, 'shell')
    return
  }
  if (stdinRuns(name, io, st)) return
  if (io.stdinText !== undefined) st.walker.script(parseShell(io.stdinText, 1), cloneEnv(env), st, null)
  else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, 'shell')
}
