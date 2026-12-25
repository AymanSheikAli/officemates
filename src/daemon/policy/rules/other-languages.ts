// Rules for languages whose code is not reviewed here. A script of the project is ordinary work and a script from
// elsewhere asks, as for Python. Code given on the command line or through standard input always asks.

import { checkRunsFetched, stdinRuns } from '../code/run-code'
import { firstPositional } from '../shell/options'
import { add } from '../state'
import { own, setOf } from '../text'
import type { Call, RuleTable } from '../types'
import { adds } from './new-packages'

interface Language {
  label: string
  /** Options that carry code, alone or as --eval=code. */
  code: RegExp
  /** Options that take another value. */
  values?: ReadonlySet<string>
  /** The word in front of a script or of code: crystal eval '..'. */
  sub?: RegExp
}

const LISP_CODE = /^--?(?:eval|e|x)$/

const LANGUAGES: Record<string, Language> = {
  julia: { label: 'Julia', code: /^(?:-[eE]|--eval|--print)$/, values: setOf('-L', '--load', '-t', '-p') },
  elixir: { label: 'Elixir', code: /^(?:-e|--eval|--rpc-eval)$/, values: setOf('-r', '-pr', '-pa', '-S') },
  iex: { label: 'Elixir', code: /^(?:-e|--eval|--dot-iex)$/, values: setOf('-r', '-pr', '-pa', '-S') },
  mix: { label: 'Elixir', code: /^(?:-e|--eval)$/, sub: /^run$/ },
  erl: { label: 'Erlang', code: /^-(?:eval|s|run)$/ },
  raku: { label: 'Raku', code: /^-e$/, values: setOf('-I', '-M') },
  groovy: { label: 'Groovy', code: /^-e$/, values: setOf('-cp', '-classpath') },
  scala: { label: 'Scala', code: /^(?:-e|--execute-scala-script(?:-snippet)?|--script-snippet)$/ },
  'scala-cli': { label: 'Scala', code: /^(?:-e|--execute-scala-script(?:-snippet)?|--script-snippet)$/ },
  amm: { label: 'Scala', code: /^(?:-c|--code)$/ },
  kotlin: { label: 'Kotlin', code: /^(?:-e|-expression)$/, values: setOf('-cp', '-classpath', '-howtorun') },
  jshell: { label: 'Java', code: /^$/ },
  swift: { label: 'Swift', code: /^-e$/ },
  ipython: { label: 'Python', code: /^-c$/ },
  tclsh: { label: 'Tcl', code: /^$/ },
  wish: { label: 'Tcl', code: /^$/ },
  clojure: { label: 'Clojure', code: /^(?:-e|--eval|-Sdeps)$/ },
  clj: { label: 'Clojure', code: /^(?:-e|--eval|-Sdeps)$/ },
  bb: { label: 'Clojure', code: /^(?:-e|--eval)$/ },
  nim: { label: 'Nim', code: /^--eval$/ },
  crystal: { label: 'Crystal', code: /^$/, sub: /^eval$/ },
  ghci: { label: 'Haskell', code: /^-e$/ },
  ghc: { label: 'Haskell', code: /^-e$/ },
  runghc: { label: 'Haskell', code: /^-e$/ },
  ocaml: { label: 'OCaml', code: /^-e$/ },
  guile: { label: 'Scheme', code: /^-c$/ },
  racket: { label: 'Racket', code: /^(?:-e|--eval)$/ },
  sbcl: { label: 'Lisp', code: LISP_CODE },
  clisp: { label: 'Lisp', code: LISP_CODE },
  ecl: { label: 'Lisp', code: LISP_CODE },
  emacs: { label: 'Emacs Lisp', code: /^--?(?:eval|execute|f|funcall|l|load|script)$/ },
  emacsclient: { label: 'Emacs Lisp', code: /^(?:-e|--eval)$/ },
  octave: { label: 'Octave', code: /^--eval$/ },
  matlab: { label: 'MATLAB', code: /^-(?:r|batch)$/ },
  gjs: { label: 'JavaScript', code: /^(?:-c|--command)$/ },
  qjs: { label: 'JavaScript', code: /^(?:-e|--eval)$/ },
  xonsh: { label: 'xonsh', code: /^-c$/ },
  nu: { label: 'Nushell', code: /^(?:-c|--commands|-e|--execute)$/ },
  elvish: { label: 'Elvish', code: /^-c$/ },
}

export const OTHER_LANGUAGE_RULES: RuleTable = Object.keys(LANGUAGES).map(
  (name) => [name, /^(?:mix|swift)$/.test(name) ? withPackages : languageRules] as const,
)

/** mix and swift run code and add packages. */
function withPackages(call: Call): void {
  languageRules(call)
  adds(call)
}

/** What a Julia project runs all day: julia --project -e 'using Pkg; Pkg.test()'. */
const JULIA_PROJECT =
  /^\s*(?:using|import) Pkg;?\s*(?:Pkg\.(?:test|instantiate|build|precompile|status|resolve)\(\);?\s*)+$/

function languageRules({ name, args, env, st, io }: Call): void {
  const language = own(LANGUAGES, name)
  if (!language) return
  const { label, code, values = setOf(), sub } = language
  if (args.length === 1 && /^--?(?:v|version|h|help)$/i.test(args[0]?.text ?? '')) return
  const word = args[0]?.text ?? ''
  if (sub && !sub.test(word)) return
  const rest = sub ? args.slice(1) : args
  const at = rest.findIndex((w) => code.test(w.text.replace(/[:=].*$/s, '')) && w.text !== '')
  if (at >= 0) {
    if (name !== 'julia' || !JULIA_PROJECT.test(rest[at + 1]?.text ?? ''))
      add(st, `Runs inline ${label} code that is not checked here (${name} ${rest[at]?.text.slice(0, 20)})`)
    return
  }
  if (name === 'crystal') add(st, `Runs inline ${label} code that is not checked here (${name} eval)`)
  const script = rest[firstPositional(rest, values)]
  if (script && script.text !== '-') {
    if (/[./]/.test(script.text)) checkRunsFetched(script, env, st, name)
  } else if (!stdinRuns(name, io, st) && (io.stdinText !== undefined || io.stdinFile))
    add(st, `Runs ${label} code from standard input that is not checked here (${name})`)
}
