// Rules for language interpreters: python, node, deno, perl, ruby, php, lua, R. They find the code or script; code/
// reviews it.

import { posix } from 'node:path'
import { codePathChecks, inlineCodeRules } from '../code/inline-code'
import { checkRunsFetched, checkRunsPath, stdinRuns } from '../code/run-code'
import { checkWriteTarget } from '../files/access'
import { inlineCode, NODE_VALUE, pythonInvocation, SCRIPT_LANG } from '../programs/interpreters'
import { LOCAL_HOST } from '../programs/requests'
import { parseFlags } from '../shell/options'
import { textWord, words } from '../shell/words'
import { add } from '../state'
import { own, setOf, wordSet } from '../text'
import type { Call, Env, IO, RuleTable, RunLang, State, XWord } from '../types'
import { unpacksInto } from './archives'
import { djangoRules } from './databases'
import { addsPackages, runsPackages } from './new-packages'

export const INTERPRETER_RULES: RuleTable = [
  ['python', pythonRules],
  ['node deno tsx ts-node', ({ name, args, env, st, io }) => jsRules(name, args, env, st, io)],
  ['perl ruby php lua r rscript', scriptLangRules],
  ['osascript', ({ st }) => add(st, 'Runs AppleScript, which can control other apps (osascript)')],
  ['pwsh powershell', powershellRules],
]

function powershellRules({ name, a, st }: Call): void {
  if (a.some((x) => /^-(?:c|e|ec|enc\w*|com\w*)$/i.test(x)))
    add(st, `Runs PowerShell code that is not checked here (${name})`)
}

function pythonRules({ args, env, st, io }: Call): void {
  const { code, module: mod, script, rest: tail } = pythonInvocation(args)
  if (code) {
    inlineCodeRules('Python', code, env, st)
    return
  }
  if (mod !== undefined) {
    const rest = words(tail)
    if (/^(?:http\.server|SimpleHTTPServer)$/.test(mod)) {
      const bind = rest.findIndex((x) => x === '-b' || x === '--bind')
      const addr = bind >= 0 ? (rest[bind + 1] ?? '') : ''
      if (!LOCAL_HOST.test(addr)) add(st, `Serves files over the network (python -m ${mod})`)
    }
    // python -m pip is pip
    if (MODULE_PROGRAMS.has(mod)) st.walker.argv([textWord(mod), ...tail], env, st, io)
    if (/^(?:zipfile|tarfile)$/.test(mod) && /^(?:-e|--extract)$/.test(rest[0] ?? ''))
      unpacksInto(`python -m ${mod}`, rest[2] ?? '.', [], env, st)
    if (mod === 'timeit') for (const w of tail) if (!/^-/.test(w.text)) inlineCodeRules('Python', w, env, st)
    return
  }
  if (!script || script.text === '-' || script.text === '/dev/stdin')
    stdinCode('python', 'Python', env, st, io)
  else if (script.proc) add(st, 'Runs code from a process substitution (python)')
  else if (posix.basename(script.text) === 'manage.py') djangoRules(words(tail), st)
  else checkRunsFetched(script, env, st, 'python', 'Python')
}

/** Tools that are also started as a module of Python. */
const MODULE_PROGRAMS = wordSet(
  'pip pipx pipenv uv poetry pdm hatch flit twine easy_install conda ansible pre_commit',
)

function stdinCode(name: string, lang: 'Python' | 'JavaScript', env: Env, st: State, io: IO): void {
  if (stdinRuns(name, io, st)) return
  if (io.stdinText !== undefined) inlineCodeRules(lang, textWord(io.stdinText), env, st)
  else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, lang)
}

export function jsRules(name: string, args: XWord[], env: Env, st: State, io: IO): void {
  if (name === 'deno') {
    denoRules(args, env, st, io)
    return
  }
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const a = w.text
    if (/^(?:-e|--eval|-p|--print|-pe)$/.test(a)) {
      const code = args[i + 1]
      if (code) inlineCodeRules('JavaScript', code, env, st)
      return
    }
    if (/^--(?:eval|print)=/.test(a)) {
      inlineCodeRules('JavaScript', { ...w, text: a.slice(a.indexOf('=') + 1) }, env, st)
      return
    }
    if (NODE_VALUE.has(a)) {
      i++
      continue
    }
    if (a.startsWith('-') && a !== '-') continue
    if (w.proc) add(st, `Runs code from a process substitution (${name})`)
    else if (a === '-' || a === '/dev/stdin') stdinCode(name, 'JavaScript', env, st, io)
    else checkRunsFetched(w, env, st, name, 'JavaScript')
    return
  }
  stdinCode(name, 'JavaScript', env, st, io)
}

function denoRules(args: XWord[], env: Env, st: State, io: IO): void {
  const sub = args[0]?.text ?? ''
  const label = `deno ${sub}`
  const { positional, long } = parseFlags(args.slice(1), setOf('-L', '--log-level', '-c', '--config'))
  const target = positional[0]
  if (sub === 'eval' && args[1]) inlineCodeRules('JavaScript', args[1], env, st)
  else if (/^(?:add|install|i)$/.test(sub)) addsPackages(label, positional, env, st, 'npm')
  else if (target && (sub === 'create' || (sub === 'init' && long.has('npm'))))
    runsPackages(label, [target], env, st, undefined)
  else if (/^(?:run|x|serve)$/.test(sub)) {
    if (target && /^https?:\/\//.test(target.text)) add(st, `Runs code downloaded from a URL (${label})`)
    else if (target && (sub === 'x' || /^(?:npm|jsr):/.test(target.text)))
      runsPackages(label, [target], env, st, 'npm')
    else if (target?.text === '-') stdinCode('deno', 'JavaScript', env, st, io)
    else checkRunsFetched(target, env, st, 'deno', 'JavaScript')
  }
}

function scriptLangRules({ name, args, env, st, io }: Call): void {
  const lang = own(SCRIPT_LANG, name)
  if (!lang) return
  if (name === 'php') {
    const s = args.findIndex((w) => w.text === '-S')
    if (s >= 0) {
      const addr = (args[s + 1]?.text ?? '').replace(/:\d+$/, '')
      if (!LOCAL_HOST.test(addr)) add(st, 'Serves files over the network (php -S)')
    }
  }
  if (name === 'perl' && args.some((w) => /^-M(?:CPAN|App::cpanminus|LWP|HTTP|Net|IO::Socket)/.test(w.text)))
    add(st, 'Runs inline Perl that can run commands, delete files or use the network')
  if (name === 'perl' && args.some((w) => /^-[a-zA-Z]*i/.test(w.text) && !w.text.startsWith('--'))) {
    const files = args.filter((w, k) => !w.text.startsWith('-') && !lang.flag.test(args[k - 1]?.text ?? ''))
    for (const t of files) checkWriteTarget(t, env, st)
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (lang.values.has(a)) {
      i++
      continue
    }
    if (lang.flag.test(a)) {
      const code = inlineCode(lang, args, i)
      if (!code) return
      if (code.dyn) add(st, `Runs inline ${lang.label} code built at run time`)
      else {
        if (lang.risky.test(code.text))
          add(st, `Runs inline ${lang.label} that can run commands, delete files or use the network`)
        codePathChecks(code.text, lang.label, env, st)
      }
      return
    }
    if (!a.startsWith('-') || a === '-') {
      if (a === '-') stdinScript(name, lang, env, st, io)
      else if (args[i]?.proc) add(st, `Runs code from a process substitution (${name})`)
      else checkRunsFetched(args[i], env, st, name, lang.label as RunLang)
      return
    }
  }
  stdinScript(name, lang, env, st, io)
}

function stdinScript(
  name: string,
  lang: { risky: RegExp; label: string },
  env: Env,
  st: State,
  io: IO,
): void {
  if (stdinRuns(name, io, st)) return
  if (io.stdinText !== undefined) {
    if (lang.risky.test(io.stdinText))
      add(st, `Runs ${lang.label} that can run commands, delete files or use the network`)
    codePathChecks(io.stdinText, lang.label, env, st)
  } else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, lang.label as RunLang)
}
