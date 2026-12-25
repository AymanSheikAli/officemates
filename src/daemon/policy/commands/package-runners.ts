// Wrappers that start a program from a package: npx, bunx, pnpm dlx, uv run, poetry run, bundle exec. They find the
// program and report packages that the project does not have, or that come from somewhere else than the usual registry.
// A subcommand that runs nothing (npm install, uv add) gives undefined and is left to the rules for packages.

import { resolvePath } from '../files/paths'
import {
  OFF_REGISTRY,
  PACKAGE_EXEC,
  PM_VALUE,
  PY_INDEX,
  PY_URL,
  packageBin,
  packageManagerCall,
} from '../programs/package-managers'
import { fromElsewhere, runsPackages } from '../rules/new-packages'
import { type Flags, firstPositional, parseFlags, valuesOf } from '../shell/options'
import { joinArgs, textWord, words } from '../shell/words'
import { add, cloneEnv } from '../state'
import { own, snippet, wordSet } from '../text'
import type { Env, State, Unwrapped, WrapperCall, XWord } from '../types'

const NPX_VALUE = wordSet(`
  -p --package -c --call --registry --cache --userconfig --prefix -w --workspace --node-options --shell
  --script-shell
`)

export const npx = ({ name, args, env, st }: WrapperCall) => packageRunner(name, args, NPX_VALUE, env, st)

/** npm exec, pnpm dlx, yarn dlx, bun x and npm explore. */
export function packageManagerExec({ name, args, env, st }: WrapperCall): Unwrapped | null | undefined {
  const { sub, before, rest } = packageManagerCall(name, args)
  if (name === 'npm' && sub === 'explore') {
    // npm explore <package> -- <command> runs the command in a shell
    const command = rest.slice(1).filter((w, k) => k > 0 || w.text !== '--')
    if (command.length) st.walker.shellText(joinArgs(command), env, st, 'npm explore')
    return null
  }
  if (!own(PACKAGE_EXEC, name)?.has(sub)) return undefined
  // pnpm's -c only says that the program is started in a shell.
  const values = new Set([...NPX_VALUE, ...(own(PM_VALUE, name) ?? [])])
  if (name === 'pnpm') values.delete('-c')
  // pnpm --package=x dlx y
  return packageRunner(`${name} ${sub}`, [...before, ...rest], values, env, st)
}

/** corepack pnpm .. is pnpm. `corepack use yarn@https://..` takes the package manager itself from an address. */
export function corepack({ args, st }: WrapperCall): Unwrapped | undefined {
  const manager = args[0]
  const address = args.find((w) => /^\w+@\w+:\/\//.test(w.text))
  if (address) add(st, `Installs a package manager from an address: ${snippet(address.text, 60)} (corepack)`)
  if (!manager || !/^(?:npm|pnpm|yarn)(?:@|$)/.test(manager.text)) return undefined
  return { argv: [{ ...manager, text: packageBin(manager.text) }, ...args.slice(1)] }
}

export const uvx = ({ args, env, st }: WrapperCall) => downloadingRunner('uvx', args, env, st)

export function uv({ args, env, st }: WrapperCall): Unwrapped | null | undefined {
  if (args[0]?.text === 'tool' && args[1]?.text === 'run')
    return downloadingRunner('uv tool run', args.slice(2), env, st)
  return args[0]?.text === 'run' ? projectEnvRunner('uv run', args.slice(1), env, st) : undefined
}

export const pipx = ({ args, env, st }: WrapperCall): Unwrapped | null | undefined =>
  args[0]?.text === 'run' ? downloadingRunner('pipx run', args.slice(1), env, st) : undefined

/** `poetry run x`, `bundle exec x`: the subcommand that starts a program of the project. */
export const projectRun =
  (sub: string) =>
  ({ name, args, env, st }: WrapperCall): Unwrapped | null | undefined =>
    args[0]?.text === sub ? projectEnvRunner(`${name} ${sub}`, args.slice(1), env, st) : undefined

/** hatch run x, hatch env run -- x */
export function hatch({ args, env, st }: WrapperCall): Unwrapped | null | undefined {
  if (args[0]?.text === 'run') return projectEnvRunner('hatch run', args.slice(1), env, st)
  return args[0]?.text === 'env' && args[1]?.text === 'run'
    ? projectEnvRunner('hatch env run', args.slice(2), env, st)
    : undefined
}

/** npx / bunx / pnpm dlx / npm exec: the package's binary is the command that really runs. */
function packageRunner(
  label: string,
  args: XWord[],
  withValue: ReadonlySet<string>,
  env: Env,
  st: State,
): Unwrapped | null {
  const f = parseFlags(args, withValue, true)
  packageSources(label, f, env, st)
  const calls = valuesOf(f, 'c', 'call')
  for (const c of calls) st.walker.shellText(textWord(c), env, st, `${label} -c`)
  if (calls.length) return null
  const first = f.positional[0]
  if (!first) return null
  const explicit = f.values.has('p') || f.values.has('package')
  const bin: XWord = explicit || first.dyn ? first : { ...first, text: packageBin(first.text) }
  return { argv: [bin, ...f.positional.slice(1)], packaged: true }
}

/** npx and similar runners with a package the project does not have, or from elsewhere than the registry. */
function packageSources(label: string, f: Flags, env: Env, st: State): void {
  const specs = valuesOf(f, 'p', 'package').map(textWord)
  if (!specs.length && f.positional[0] && !f.values.has('c') && !f.values.has('call'))
    specs.push(f.positional[0])
  const off = specs.find((w) => OFF_REGISTRY.test(w.text))
  if (off) add(st, `Runs a package from outside the registry (${label} ${snippet(off.text, 40)})`)
  // pnpm exec and yarn exec only start what is installed, and so does npx with --no.
  else if (!/^(?:pnpm|yarn) exec$/.test(label) && !f.long.has('no-install') && !f.long.has('no')) {
    // npx tsc starts the program of the project; pnpm dlx tsc downloads a package called tsc.
    const ownProgram = (w: XWord) =>
      !/ dlx$|^pnpx$/.test(label) && !w.dyn && st.ctx.installed.program(w.text, env.cwd ?? st.ctx.cwd)
    const named = f.values.has('p') || f.values.has('package')
    runsPackages(label, named ? specs : specs.filter((w) => !ownProgram(w)), env, st, 'npm')
  }
  if (f.long.has('registry')) add(st, `Runs a package from another registry (${label} --registry)`)
  if (['userconfig', 'script-shell', 'shell', 'node-options'].some((k) => f.long.has(k)))
    add(st, `Changes which shell or settings run package scripts (${label})`)
}

/** uv run, uvx, pipx run: the program, or a package it needs, comes from a URL or another index. */
function envRunnerSources(label: string, args: XWord[], st: State): void {
  const upToProgram = words(args.slice(0, firstPositional(args, ENV_RUN_VALUE) + 1))
  const url = upToProgram.find(
    (x, i) => !PY_INDEX.test(upToProgram[i - 1] ?? '') && PY_URL.test(x.replace(/^--?[\w-]+=/, '')),
  )
  if (url) add(st, `Runs code from outside the package index (${label} ${snippet(url, 40)})`)
  if (upToProgram.some((x) => PY_INDEX.test(x) && x !== '-f'))
    add(st, `Runs code from another package index (${label})`)
}

const ENV_RUN_VALUE = wordSet(`
  -w --with --with-editable --with-requirements --from --spec --python -p --package --directory --project --extra
  --no-extra --group --no-group --only-group --env-file --index -i --index-url --default-index --extra-index-url
  --find-links --index-strategy --keyring-provider -P --upgrade-package --upgrade-group --resolution --prerelease
  --fork-strategy --exclude-newer --exclude-newer-package --reinstall-package --link-mode --config-setting
  --no-build-package --no-binary-package --cache-dir --refresh-package --color --allow-insecure-host --config-file
  --python-platform --torch-backend -c --constraints -b --build-constraints --overrides --pip-args --gemfile --venv
  -e --env -f --file -C
`)

/** uvx, pipx run: the program comes from a package that is downloaded for it. */
function downloadingRunner(label: string, args: XWord[], env: Env, st: State): Unwrapped | null {
  const f = parseFlags(args, ENV_RUN_VALUE, true)
  const from = valuesOf(f, 'from', 'spec').map(textWord)
  const named = from.length ? from : f.positional.slice(0, 1)
  const ownFiles = (w: XWord) => /\.py$/.test(w.text) || PY_URL.test(w.text)
  runsPackages(
    label,
    named.filter((w) => !ownFiles(w)),
    env,
    st,
    'pypi',
  )
  return projectEnvRunner(label, args, env, st)
}

/** uv run / poetry run / pipenv run / pdm run / bundle exec: a program from the project's own environment. */
function projectEnvRunner(label: string, args: XWord[], env: Env, st: State): Unwrapped | null {
  envRunnerSources(label, args, st)
  const f = parseFlags(args, ENV_RUN_VALUE, true)
  const extra = valuesOf(f, 'with', 'w').flatMap((x) => x.split(','))
  runsPackages(`${label} --with`, extra.filter((x) => !PY_URL.test(x)).map(textWord), env, st, 'pypi')
  for (const list of valuesOf(f, 'with-requirements')) fromElsewhere(label, list, env, st)
  // uv --directory web run x and poetry -C web run x start it in that folder.
  const folder = valuesOf(f, 'directory', 'C').pop()
  const inner = folder ? { ...cloneEnv(env), cwd: resolvePath(folder, env.cwd, st.ctx) } : env
  const i = firstPositional(args, ENV_RUN_VALUE)
  const module = args.findIndex((w, k) => k < i && (w.text === '-m' || w.text === '--module'))
  const python: XWord = textWord('python')
  if (module >= 0) return { argv: [python, textWord('-m'), ...args.slice(module + 1)], env: inner }
  const bin = args[i]
  if (!bin) return null
  if (/\.py$/.test(bin.text)) return { argv: [python, ...args.slice(i)], env: inner }
  return { argv: args.slice(i), packaged: true, env: inner }
}
