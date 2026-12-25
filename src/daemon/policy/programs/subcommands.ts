// Tools with subcommands take options in front of them: `cargo --quiet install x`, `uv --directory web tool -q run x`,
// `go -C web run x`. The rules look at the first word, so the subcommand is put there and the options move behind it.

import { firstPositional } from '../shell/options'
import { own, wordSet } from '../text'
import type { XWord } from '../types'

const PIP = `
  --python --log --keyring-provider --proxy --retries --timeout --exists-action --trusted-host --cert --client-cert
  --cache-dir --use-feature --use-deprecated --resume-retries
`
const UV = '--cache-dir --color --allow-insecure-host --directory --project --config-file --python-preference'
const CONDA = '-n --name -p --prefix -r --root-prefix --rc-file --log-level'

/** For each tool the options that take a value and may come before the subcommand. */
const VALUE_BEFORE: Record<string, ReadonlySet<string>> = Object.fromEntries(
  [
    ['asdf dotnet dart flutter gem brew jupyter pipx rustup rye sdk twine volta', ''],
    ['bundle', '-r --retry'],
    ['cargo', '--color --config -Z -C --manifest-path --lockfile-path --target-dir'],
    ['composer', '-d --working-dir'],
    ['conda mamba micromamba', CONDA],
    ['deno', '-L --log-level'],
    ['flit', '-f --ini-file --repository --pypirc'],
    ['go', '-C'],
    ['hatch', '-e --env -p --project --cache-dir --data-dir --config'],
    ['mise', '-C --cd -E --env -j --jobs --log-level'],
    [
      'nix',
      '--extra-experimental-features --experimental-features --log-format -j --cores --store --builders',
    ],
    ['pdm', '-c --config -p --project'],
    ['pip', PIP],
    ['pipenv', '--python --pypi-mirror --categories'],
    ['pixi', '--color --manifest-path'],
    ['poetry', '-C --directory -P --project'],
    ['uv', UV],
  ].flatMap(([names = '', options = '']) => [...wordSet(names)].map((name) => [name, wordSet(options)])),
)

/** Subcommands with subcommands of their own: `uv tool run`, `poetry self add`. */
const GROUPS: Record<string, RegExp> = {
  asdf: /^plugin$/,
  bundle: /^plugin$/,
  conda: /^env$/,
  dotnet: /^(?:tool|nuget|new|package)$/,
  go: /^mod$/,
  hatch: /^env$/,
  jupyter: /^(?:lab|server)?extension$/,
  mise: /^plugins?$/,
  nix: /^profile$/,
  pdm: /^(?:self|plugin)$/,
  pip: /^config$/,
  poetry: /^self$/,
  uv: /^(?:tool|pip|self|python)$/,
}

export function subcommandFirst(name: string, args: XWord[]): XWord[] {
  const values = own(VALUE_BEFORE, name)
  if (!values) return args
  // cargo +nightly install x
  const words = name === 'cargo' && args[0]?.text.startsWith('+') ? args.slice(1) : args
  const [sub, ...rest] = firstWordFirst(words, values)
  if (!sub) return words
  return own(GROUPS, name)?.test(sub.text) ? [sub, ...firstWordFirst(rest, values)] : [sub, ...rest]
}

function firstWordFirst(args: XWord[], values: ReadonlySet<string>): XWord[] {
  const i = firstPositional(args, values)
  const word = args[i]
  return i === 0 || !word ? args : [word, ...args.slice(0, i), ...args.slice(i + 1)]
}
