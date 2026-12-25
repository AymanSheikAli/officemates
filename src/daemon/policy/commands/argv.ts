// Reviews one command, given as its words: skips shell keywords, takes wrappers off, runs the rule for the program and
// then the checks that apply to all of them. The order of these steps is part of the behaviour.

import { checkRunsFetched } from '../code/run-code'
import { MAX_BLOCKS } from '../limits'
import { migrationTool } from '../programs/migrations'
import { commandName } from '../programs/names'
import { subcommandFirst } from '../programs/subcommands'
import { officematesCliArgs, officematesRules } from '../rules/agents'
import { runRule } from '../rules/index'
import { words } from '../shell/words'
import { add, cloneEnv } from '../state'
import { snippet, wordSet } from '../text'
import type { CmdInfo, Env, IO, State, XWord } from '../types'
import { genericChecks } from './generic-checks'
import { analyzeSubscripts, SUBSCRIPT_BUILTINS } from './hidden-commands'
import { checkPackagedRun, checkProjectRun, projectRunner } from './project-code'
import { readOnlyArgv } from './read-only'
import { ASSIGNMENT, persistAssignment, secretVarUse } from './variables'
import { NEEDS_SUBCOMMAND, unwrap } from './wrappers'

export const KEYWORDS_SKIP = wordSet('! { } ]] then else elif do done fi esac if while until coproc')
const HEADER_KEYWORDS = new Set(['for', 'foreach', 'select', 'case', '[[', ']]', '((', 'in'])

/** Whether the output is decoded data: `base64 -d | sh` runs text nobody can read here. */
function decodes(info: CmdInfo): boolean {
  const a = words(info.args)
  if (info.name === 'base64' || info.name === 'base32' || info.name === 'basenc') {
    return a.some((x) => x === '-d' || x === '-D' || x === '--decode' || /^-[a-zA-Z]*[dD]/.test(x))
  }
  if (info.name === 'xxd') return a.some((x) => /^-[a-z]*r/.test(x))
  if (info.name === 'openssl') return a.includes('-d') || a.includes('base64') || a.includes('enc')
  if (info.name === 'uudecode' || info.name === 'gunzip' || info.name === 'zcat') return true
  return info.name === 'rev' || info.name === 'tr'
}

export function analyzeArgv(argvIn: XWord[], env: Env, st: State, io: IO, blocks = 0): CmdInfo | null {
  if (blocks > MAX_BLOCKS) {
    add(st, 'Command is nested too deeply to review')
    return null
  }
  const next = (argv: XWord[]) => analyzeArgv(argv, env, st, io, blocks + 1)
  let { argv, block } = skipKeywords(argvIn, st)
  if (argv[0]?.text === 'function' && !argv[0].dyn) {
    st.readOnly = false
    const body = argv.findIndex((w) => w.raw === '{')
    return next(argv.slice(body > 0 ? body : 2))
  }
  const end = block ? argv.findIndex((w) => w.raw === '}') : -1
  if (end >= 0) {
    // zsh closes a block without a separator, and more may follow: { a } always { b }
    const after = argv.slice(argv[end + 1]?.raw === 'always' ? end + 2 : end + 1)
    if (after.length) next(after)
    argv = argv.slice(0, end)
  }
  argv = takeAssignments(argv, env, st)
  const first = argv[0]
  if (!first) return null
  if (HEADER_KEYWORDS.has(first.text)) {
    const inside = afterHeader(argv, env, st)
    return inside.length ? next(inside) : null
  }
  const name = knownName(first, argv, env, st)
  if (!name) return null
  st.ran = new Set()
  if (first.text.includes('/')) checkRunsFetched(first, env, st, name)
  const args = subcommandFirst(name, argv.slice(1))

  const inner = unwrap({ name, args, env, st, io })
  if (inner === undefined) return reviewProgram(name, [first, ...args], env, st, io)
  // Wrappers run another program; `command -v x` only looks one up.
  if (!(name === 'command' && inner === null && args.some((a) => a.text === '-v' || a.text === '-V')))
    st.readOnly = false
  if (inner === null) {
    if (io.perItem && onlyOptions(args)) add(st, `Runs a command named by its input (${name})`)
    return { name, args, downloads: false, decodes: false }
  }
  const result = analyzeArgv(inner.argv, inner.env ?? env, st, inner.io ?? io, blocks + 1)
  if (inner.packaged) checkPackagedRun(name, inner.argv, env, st, io)
  return result
}

/** The words after `then`, `do`, `{` and the like. `block`: a `{` was among them. */
function skipKeywords(argv: XWord[], st: State): { argv: XWord[]; block: boolean } {
  let start = 0
  let block = false
  const skipped = (w: XWord | undefined, before: XWord | undefined) =>
    w !== undefined && !w.dyn && (KEYWORDS_SKIP.has(w.text) || (w.raw === 'always' && before?.raw === '}'))
  while (skipped(argv[start], argv[start - 1])) {
    if (argv[start]?.raw === '{') block = true
    if (argv[start]?.text === 'coproc') {
      st.background = true
      st.readOnly = false
      if (argv[start + 2]?.raw === '{') start++ // coproc NAME { cmd; }
    }
    start++
  }
  return { argv: argv.slice(start), block }
}

/** zsh: `if [[ a ]] then X=1 cmd`, where the command follows on the same line. */
function takeAssignments(argv: XWord[], env: Env, st: State): XWord[] {
  let rest = argv
  for (let w = rest[0]; w && ASSIGNMENT.test(w.raw); w = rest[0]) {
    st.readOnly = false
    persistAssignment(w, rest.length > 1 ? cloneEnv(env) : env, st)
    rest = rest.slice(1)
  }
  return rest
}

/**
 * What follows the head of a for, case, [[ or ((, when it goes on without a separator: `for x do cmd`, and in zsh
 * `if [[ x ]] then cmd`. Loop variables and arithmetic are not followed, so this is never a plain read.
 */
function afterHeader(argv: XWord[], env: Env, st: State): XWord[] {
  st.readOnly = false
  const test = argv[0]?.text === '[['
  const end = argv.findIndex((w, k) => (test ? w.raw === ']]' : k > 0 && (w.raw === 'do' || w.raw === '{')))
  if (test) for (const w of end > 0 ? argv.slice(0, end) : argv) analyzeSubscripts(w.text, env, st)
  return end > 0 ? argv.slice(end + 1) : []
}

/** The name of the program. Nothing when it is only known at run time, which is reported. */
function knownName(first: XWord, argv: XWord[], env: Env, st: State): string | undefined {
  const shown = () => snippet(first.raw, 40)
  const unknown = first.dyn || (first.param && !/\w/.test(first.text))
  if (first.param || unknown) {
    st.readOnly = false
    add(st, `Command name is built at run time (${shown()})`)
  }
  if (unknown) {
    genericChecks('', argv.slice(1), env, st)
    return undefined
  }
  if (first.sub) add(st, `Command name comes from command output (${shown()})`)
  if (first.glob) add(st, `Command name uses a wildcard (${shown()})`)
  return commandName(first.text)
}

const onlyOptions = (args: XWord[]) => args.every((a) => a.text.startsWith('-'))

/** The rule for one program, and the checks that apply to every program. */
function reviewProgram(name: string, argv: XWord[], env: Env, st: State, io: IO): CmdInfo {
  const first = argv[0] as XWord
  const args = argv.slice(1)
  const info: CmdInfo = { name, args, downloads: false, decodes: false }
  if (st.readOnly && !readOnlyArgv(name, first, args, env, st)) st.readOnly = false

  const before = st.reasons.length
  const ran = st.ran
  if (io.perItem && NEEDS_SUBCOMMAND.has(name) && onlyOptions(args))
    add(st, `Runs a subcommand named by its input (${name})`)
  if (SUBSCRIPT_BUILTINS.has(name)) for (const w of args) analyzeSubscripts(w.text, env, st)
  for (const w of args) for (const v of w.secretVars) if (name !== 'test' && name !== '[') secretVarUse(st, v)
  const officemates = officematesCliArgs(name, first, args)
  if (officemates) officematesRules(officemates, st)
  runRule({ name, args, a: words(args), env, st, io, info })
  info.decodes = decodes(info)
  genericChecks(name, args, env, st, io)
  const migration = migrationTool(name, args)
  if (migration) add(st, `Applies database migrations or seeds (${snippet(migration, 50)})`)
  const runner = projectRunner(name, first, args, env, st, io)
  if (runner) checkProjectRun(runner, argv, ran, env, st)
  if (st.reasons.length === before && args.some((a) => a.text === '--force') && name !== 'rm') {
    add(st, `Uses --force, which skips safety checks (${name})`)
  }
  return info
}
