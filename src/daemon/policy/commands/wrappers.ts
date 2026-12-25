// Wrappers are programs that run another command: sudo, env, xargs, timeout, nohup and so on. This finds the command
// inside, which is then reviewed like any other; the wrapper itself is only reported when it matters (sudo).

import { checkWriteTarget } from '../files/access'
import { resolvePath } from '../files/paths'
import { miseRules } from '../rules/new-packages'
import { variableRules } from '../rules/variables'
import { firstPositional, parseFlags } from '../shell/options'
import { blankWord, joinArgs, shellQuote, textWord } from '../shell/words'
import { add, cloneEnv } from '../state'
import { own, setOf, wordSet } from '../text'
import type { Env, State, Unwrapped, WrapperCall, XWord } from '../types'
import { parallel, xargs } from './item-runners'
import { corepack, hatch, npx, packageManagerExec, pipx, projectRun, uv, uvx } from './package-runners'
import { ASSIGNMENT, persistAssignment } from './variables'

/** The command inside, null when nothing is left to review, undefined when these arguments wrap no command. */
type Wrapper = (call: WrapperCall) => Unwrapped | null | undefined

const SUDO_VALUE = wordSet(`
  -u -g -h -p -C -D -r -t -T -U --user --group --host --prompt --chdir --role --type --close-from
  --other-user
`)
const FLOCK_VALUE = setOf('-w', '--timeout', '-E', '--conflict-exit-code')
const NO_VALUES: ReadonlySet<string> = new Set()

const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map(
  (
    [
      ['- nocorrect nohup unbuffer chronic builtin noglob entr', plain()],
      ['time gtime', plain(setOf('-f', '-o', '--format', '--output'))],
      ['nice', plain(setOf('-n', '--adjustment'))],
      ['timeout gtimeout', plain(setOf('-s', '-k', '--signal', '--kill-after'), 1)],
      ['stdbuf', plain(setOf('-i', '-o', '-e', '--input', '--output', '--error'))],
      ['caffeinate', plain(setOf('-t', '-w'))],
      ['exec', plain(setOf('-a'))],
      ['shx env-cmd watchexec', plain(wordSet('-f --file -e --environments --exts -w --watch'))],
      ['repeat', ({ args }) => from(args, 1)],
      ['command', unless(setOf('-v', '-V'), plain())],
      ['ionice', unless(setOf('-p', '--pid'), plain(setOf('-c', '-n', '--class', '--classdata')))],
      ['flock', commandOption('flock -c', plain(FLOCK_VALUE, 1))],
      ['script', commandOption('script -c', plain(setOf('-t', '-T', '-F', '-B'), 1))],
      ['sudo doas pkexec run0', sudo],
      ['su', su],
      ['env', envCommand],
      ['cross-env cross-env-shell', crossEnv],
      ['setsid', setsid],
      ['watch', watch],
      ['xargs', xargs],
      ['parallel', parallel],
      ['npx bunx pnpx', npx],
      ['npm pnpm yarn bun', packageManagerExec],
      ['corepack', corepack],
      ['uvx', uvx],
      ['uv', uv],
      ['pipx', pipx],
      ['poetry pipenv pdm rye', projectRun('run')],
      ['hatch', hatch],
      ['bundle', projectRun('exec')],
    ] satisfies [string, Wrapper][]
  ).flatMap(([names, wrapper]) => [...wordSet(names)].map((name) => [name, wrapper] as const)),
)

/** Takes a wrapper off: the command inside, null when nothing is left to review, undefined when it is no wrapper. */
export function unwrap(call: WrapperCall): Unwrapped | null | undefined {
  const wrapper = WRAPPERS.get(call.name)
  if (wrapper) return wrapper(call)
  const git = GIT_PROGRAMS.exec(call.name)
  if (git?.[1]) return { argv: ['git', git[1]].map(textWord).concat(call.args) }
  if (call.name === 'mise') miseRules(call)
  return environmentWrapper(call.name, call.args)
}

const from = (args: XWord[], i: number): Unwrapped | null =>
  i < args.length ? { argv: args.slice(i) } : null

/** Options, then `skip` more words (the 5 of `timeout 5 rm`), then the command. */
function plain(withValue = NO_VALUES, skip = 0): Wrapper {
  return ({ args }) => from(args, firstPositional(args, withValue) + skip)
}

/** With one of these options the program runs nothing: `command -v rm` only looks rm up. */
function unless(options: ReadonlySet<string>, wrapper: Wrapper): Wrapper {
  return (call) => (call.args.some((a) => options.has(a.text)) ? null : wrapper(call))
}

/** Programs that take their command as text after -c, or as words. */
function commandOption(via: string, words: Wrapper): Wrapper {
  return (call) => (reviewCommandOption(via, call) ? null : words(call))
}

function reviewCommandOption(via: string, { args, env, st }: WrapperCall): boolean {
  const i = args.findIndex((a) => a.text === '-c' || a.text === '--command')
  if (i >= 0) st.walker.shellText(args[i + 1], env, st, via)
  return i >= 0
}

function sudo({ name, args, env, st }: WrapperCall): Unwrapped | null {
  add(st, `Runs with elevated privileges (${name})`)
  if (args.some((a) => a.text === '-e' || a.text === '--edit')) {
    for (const a of parseFlags(args, SUDO_VALUE).positional) checkWriteTarget(a, env, st)
    return null
  }
  return from(args, firstPositional(args, SUDO_VALUE))
}

function su(call: WrapperCall): null {
  add(call.st, 'Switches to another user (su)')
  reviewCommandOption('su -c', call)
  return null
}

/** env [options] [NAME=value ..] command. Without a command it prints the environment. */
function envCommand({ args, env, st }: WrapperCall): Unwrapped | null {
  const inner = cloneEnv(env)
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const a = w.text
    const split = /^(?:-S|--split-string$|--split-string=)/.exec(a)
    if (split) {
      const inOneWord = a.endsWith('=') || a.length > split[0].length
      const code = inOneWord ? a.slice(split[0].length) : args[++i]?.text
      splitString(w, [code ?? '', ...args.slice(i + 1).map((x) => shellQuote(x.text))], inner, st)
      return null
    }
    const assignment = ASSIGNMENT.exec(a)
    if (a === '-u' || a === '--unset' || a === '-P') i++
    else if (a === '-C' || a === '--chdir') {
      const dir = args[++i]
      inner.cwd = dir && !dir.dyn ? resolvePath(dir.text, env.cwd, st.ctx) : null
    } else if (a.startsWith('--chdir=')) inner.cwd = resolvePath(a.slice(8), env.cwd, st.ctx)
    else if (assignment?.[1]) {
      variableRules(assignment[1], { ...w, text: a.slice(assignment[0].length) }, env, st)
    } else if (!a.startsWith('-')) return { argv: args.slice(i), env: inner }
  }
  add(st, 'Prints environment variables, which can contain secrets')
  return null
}

/** env -S 'cmd args' more: the text is split like a command line, and the other words follow. */
function splitString(option: XWord, parts: string[], env: Env, st: State): void {
  st.walker.shellText({ ...blankWord(option.text), text: parts.join(' ') }, env, st, 'env -S')
}

function crossEnv({ args, env, st }: WrapperCall): Unwrapped | null {
  const i = args.findIndex((w) => !ASSIGNMENT.test(w.text))
  for (const w of i < 0 ? args : args.slice(0, i)) persistAssignment(w, cloneEnv(env), st)
  return i < 0 ? null : from(args, i)
}

function setsid({ args, st }: WrapperCall): Unwrapped | null {
  if (args.some((a) => a.text === '-f' || a.text === '--fork')) st.background = true
  return from(args, firstPositional(args, NO_VALUES))
}

function watch({ args, env, st }: WrapperCall): Unwrapped | null {
  const cmd = args.slice(firstPositional(args, setOf('-n', '--interval', '-d', '-q')))
  if (!cmd.length) return null
  if (args.some((a) => a.text === '-x' || a.text === '--exec')) return { argv: cmd }
  st.walker.shellText(joinArgs(cmd), env, st, 'watch')
  return null
}

/** Programs whose first argument decides what they do: `.. | xargs git` can be any git command. */
export const NEEDS_SUBCOMMAND = wordSet('git gh docker podman npm pnpm yarn kubectl officemates')

/** `git-push` in git's own folder is `git push`. */
const GIT_PROGRAMS =
  /^git-(push|pull|fetch|clone|checkout|reset|clean|rebase|merge|apply|am|config|difftool|filter-branch|filter-repo|send-email|update-ref|credential[\w-]*)$/

/** Tools that set up an environment and run the rest of the line: the subcommand, and words before the program. */
const ENVIRONMENT_WRAPPERS: Record<string, { sub?: RegExp; skip?: number }> = {
  arch: {},
  asdf: { sub: /^exec$/ },
  conda: { sub: /^run$/ },
  direnv: { sub: /^exec$/, skip: 1 },
  dotenv: {},
  dotenvx: { sub: /^run$/ },
  fnm: { sub: /^exec$/ },
  mamba: { sub: /^run$/ },
  mise: { sub: /^(?:exec|x)$/ },
  nvm: { sub: /^exec$/, skip: 1 },
  strace: {},
  volta: { sub: /^run$/ },
  'xvfb-run': {},
}
const ENVIRONMENT_VALUE = wordSet('-n --name -p --prefix -e -f --env-file --using -o --node -s')

function environmentWrapper(name: string, args: XWord[]): Unwrapped | null | undefined {
  const spec = own(ENVIRONMENT_WRAPPERS, name)
  if (!spec || (spec.sub && !spec.sub.test(args[0]?.text ?? ''))) return undefined
  const rest = spec.sub ? args.slice(1) : args
  const dashes = rest.findIndex((w) => w.text === '--')
  const start = dashes >= 0 ? dashes + 1 : firstPositional(rest, ENVIRONMENT_VALUE) + (spec.skip ?? 0)
  return start < rest.length ? { argv: rest.slice(start) } : null
}
