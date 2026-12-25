// Rules for pip, uv, poetry and other Python package tools: packages added by name (new-packages.ts), installs outside
// the project or from a URL or another index, settings, publishing.

import { PY_INDEX, PY_URL } from '../programs/package-managers'
import { has, parseFlags, valuesOf } from '../shell/options'
import { words } from '../shell/words'
import { add } from '../state'
import { snippet, wordSet } from '../text'
import type { Call, Env, IO, RuleTable, State, XWord } from '../types'
import { addsPackages, addsUnknown, fromElsewhere } from './new-packages'

export const PYTHON_PACKAGE_RULES: RuleTable = [
  ['twine', twineRules],
  ['uv', uvRules],
  ['poetry pdm hatch flit', pythonProjectRules],
  ['pipenv', (call) => installs(call, call.args, 'pipenv', PIPENV_VALUE)],
  ['pipx', pipxRules],
  ['pip', pipRules],
  ['pip-sync', ({ args, env, st }) => takesLists('pip-sync', args, PIP_VALUE, env, st)],
  ['easy_install', ({ args, env, st }) => addsPackages('easy_install', args, env, st, 'pypi')],
]

/**
 * Options that take a value, for each tool: `-d` names a folder for pip and is a switch for pipenv and pdm, where the
 * word behind it is the package.
 */
const PIP_VALUE = wordSet(`
  -r --requirement -c --constraint --build-constraint --requirements-from-script -e --editable -t --target --platform
  --python-version --implementation --abi --root --prefix --src --upgrade-strategy -C --config-settings
  --progress-bar --root-user-action --report --group --no-binary --only-binary -i --index-url --extra-index-url -f
  --find-links -d --dest -w --wheel-dir --python --log --keyring-provider --proxy --retries --timeout --exists-action
  --trusted-host --cert --client-cert --cache-dir --use-feature --use-deprecated --resume-retries
`)
const UV_VALUE = wordSet(`
  -r --requirement --requirements -c --constraint --constraints -e -m --marker --optional --group --bounds --rev --tag
  --branch --extra --package --script --no-install-package --index --default-index -i --index-url --extra-index-url -f
  --find-links --index-strategy --keyring-provider -P --upgrade-package --upgrade-group --resolution --prerelease
  --fork-strategy --exclude-newer --exclude-newer-package --reinstall-package --link-mode -C --config-setting
  --config-settings-package --no-build-isolation-package --no-build-package --no-binary-package --cache-dir
  --refresh-package -p --python --color --allow-insecure-host --directory --project --config-file --overrides
  --excludes -b --build-constraints -t --target --prefix --no-binary --only-binary --python-version
  --python-platform --torch-backend
`)
const POETRY_VALUE = wordSet(`
  -G --group -E --extras --python --platform --source --markers -C --directory -P --project
`)
const PDM_VALUE = wordSet('-G --group -e --editable -p --project -L --lockfile -c --config --venv')
const PIPENV_VALUE = wordSet(`
  -i --index -r --requirements -e --editable --categories --extra-pip-args --python --pypi-mirror
`)

function twineRules({ a, st }: Call): void {
  if (a.includes('upload')) add(st, 'Publishes a package (twine upload)')
}

function uvRules(call: Call): void {
  const { args, a, st } = call
  if (a[0] === 'publish') add(st, 'Publishes a package (uv publish)')
  else if (a[0] === 'tool' && /^(?:install|uninstall|upgrade)$/.test(a[1] ?? ''))
    add(st, `Installs software outside the project (uv tool ${a[1]})`)
  else if (a[0] === 'pip') {
    if (a.includes('--system')) add(st, 'Installs packages into the system Python (uv pip --system)')
    if (a[1] === 'sync') takesLists('uv pip sync', args.slice(2), UV_VALUE, call.env, st)
    installs(call, args.slice(1), 'uv pip', UV_VALUE)
  } else if (a[0] === 'add') installs(call, args, 'uv', UV_VALUE)
}

function pythonProjectRules(call: Call): void {
  const { name, args, a, st } = call
  if (a[0] === 'publish') add(st, `Publishes a package (${name} publish)`)
  else if (/^(?:self|plugin)$/.test(a[0] ?? '') && /^(?:add|install|update)$/.test(a[1] ?? ''))
    add(st, `Installs software outside the project (${name} ${a[0]} ${a[1]})`)
  else if (a[0] === 'add') installs(call, args, name, name === 'pdm' ? PDM_VALUE : POETRY_VALUE)
}

function pipxRules({ a, st }: Call): void {
  if (/^(?:install|inject|upgrade|uninstall|reinstall|runpip)/.test(a[0] ?? ''))
    add(st, `Installs software outside the project (pipx ${a[0]})`)
}

function pipRules(call: Call): void {
  const { args, a, st } = call
  const verb = a[0] ?? ''
  if (verb === 'config' && /^(?:set|edit|unset)$/.test(a[1] ?? '')) {
    add(st, `Changes pip settings, such as where packages come from (pip config ${a[1]})`)
    return
  }
  if (
    /^(?:install|uninstall)$/.test(verb) &&
    (has(parseFlags(args, PIP_VALUE), 't', 'target') ||
      a.some((x) => /^--(?:user|break-system-packages|system)/.test(x)))
  )
    add(st, `Changes packages outside the project (pip ${verb})`)
  installs(call, args, 'pip', PIP_VALUE)
  if (/^(?:install|download)$/.test(verb) && args.some((w) => w.sub && w.dyn))
    add(st, `Builds a network request from command output (pip ${verb})`)
}

/** pip-sync a.txt b.txt: every argument is a file with a list of packages. */
function takesLists(label: string, args: XWord[], withValue: ReadonlySet<string>, env: Env, st: State): void {
  for (const { text } of parseFlags(args, withValue).positional)
    if (!PY_URL.test(text)) fromElsewhere(label, text, env, st)
}

/** What is installed and from where: named packages, URLs, repositories, another index (arbitrary setup.py). */
function installs(
  { env, st, io }: { env: Env; st: State; io: IO },
  args: XWord[],
  tool: string,
  withValue: ReadonlySet<string>,
): void {
  const verb = args[0]?.text ?? ''
  if (!/^(?:install|download|wheel|add)$/.test(verb)) return
  const label = `${tool} ${verb}`
  const f = parseFlags(args.slice(1), withValue)
  if (io.fromXargs && !f.positional.length) addsUnknown(label, st)
  const packages = f.positional.filter((w) => !PY_URL.test(w.text) && !PIP_ITSELF.has(w.text))
  addsPackages(label, packages, env, st, 'pypi')
  // -r and -c name a list of packages, -e a folder.
  for (const path of valuesOf(f, 'r', 'requirement', 'requirements', 'c', 'constraint', 'e', 'editable'))
    if (!PY_URL.test(path)) fromElsewhere(label, path, env, st)
  const a = words(args)
  const url = a.find(
    (x, k) =>
      !PY_INDEX.test(a[k - 1] ?? '') &&
      !PY_INDEX.test(x) &&
      // -rhttps://.. and --requirement=https://.. name a list of packages on the internet
      PY_URL.test(x.replace(/^(?:-[rce]|--[\w-]+=)/, '')),
  )
  if (url) add(st, `Installs a package from outside the package index (${tool} ${snippet(url, 40)})`)
  if (a.some((x) => PY_INDEX.test(x))) add(st, `Installs packages from another package index (${tool})`)
}

/** pip and what it builds with: `pip install --upgrade pip` is everyday work. */
const PIP_ITSELF = wordSet('pip setuptools wheel')
