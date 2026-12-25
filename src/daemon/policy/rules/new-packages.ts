// Code from the internet that the project does not have yet: a package added by its name, a program that a runner
// downloads, a container image from somebody's account. Whoever names it decides what runs here, and much of it runs
// as soon as it arrives. What the project has already stays quiet: npm ci, npx tsc.

import { inProject, resolvePath } from '../files/paths'
import { parseFlags, valuesOf } from '../shell/options'
import { textWord, words } from '../shell/words'
import { add } from '../state'
import { own, setOf, snippet, wordSet } from '../text'
import type { Call, Env, Registry, RuleTable, State, XWord } from '../types'

/** Tools that need no other rule than the one for the packages they add or run. */
export const NEW_PACKAGE_RULES: RuleTable = [
  ['composer bundle dart flutter cpan cpanm luarocks rye vcpkg dub paket', adds],
  ['conda mamba micromamba pixi', environmentRules],
  [
    'expo ng nx lerna jsr nypm ni astro sv nuxi shadcn storybook vue quasar meteor cordova ionic devbox',
    adds,
  ],
  ['nlx dlx dnx pkgx dx jbang cs coursier mint', runs],
  ['tea', teaRules],
  ['nix', nixRules],
  ['nix-shell', nixShellRules],
  ['mise', miseRules],
  ['asdf', asdfRules],
  ['code code-insiders codium cursor windsurf', editorRules],
]

/** Packages added by their names. What the project has, and its own folders, are left out. */
export function addsPackages(
  label: string,
  specs: XWord[],
  env: Env,
  st: State,
  registry: Registry | undefined,
): void {
  const names = newNames(label, specs, env, st, registry)
  if (names.length) add(st, `Adds ${names.length > 1 ? 'packages' : 'a package'}: ${shown(names)} (${label})`)
}

/** Programs that are downloaded when the project does not have them: npx some-tool. */
export function runsPackages(
  label: string,
  specs: XWord[],
  env: Env,
  st: State,
  registry: Registry | undefined,
): void {
  const names = newNames(label, specs, env, st, registry)
  if (names.length)
    add(st, `Downloads and runs a package the project does not have: ${shown(names)} (${label})`)
}

/** Packages from the lines of another command or of a file: cat list.txt | xargs npm install. */
export const addsUnknown = (label: string, st: State) =>
  add(st, `Adds packages named by another command (${label})`)

/**
 * The image of docker run. Official images have no account in their name (node:22), and neither do images the
 * project builds for itself (app). `$(docker build -q .)` is one of those too.
 */
export function usesImage(label: string, image: XWord, st: State): void {
  if (image.dyn ? /\bbuild\b/.test(image.raw) : !/\//.test(image.text) || LOCAL_REGISTRY.test(image.text))
    return
  const verb = /\bpull$/.test(label) ? 'Downloads' : 'Runs'
  add(st, `${verb} a container image that may come from the internet: ${shown([nameOf(image)])} (${label})`)
}
const LOCAL_REGISTRY = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//

/**
 * Whether the project has this package: `zod`, `@types/node`, `x@npm:zod` (zod under another name),
 * `uvicorn[standard]`. A version counts only when it is the installed one or the newest: whoever names another one
 * picks the code that runs.
 */
function isInstalled(spec: string, env: Env, st: State, registry: Registry): boolean {
  const pattern =
    registry === 'npm'
      ? /^(?:.+@npm:|npm:)?((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?/
      : /^([\w.-]+)(?:\[[^\]]*\])?(?:(?:==|@)(.+)|\s*[<>=!~;,].*)?$/
  const [whole, name, version] = pattern.exec(spec) ?? []
  if (!whole || !name) return false
  const installed = st.ctx.installed.version(registry, name, env.cwd ?? st.ctx.cwd)
  if (installed === undefined) return false
  // `requests>=2`: any limit but an exact version.
  if (registry === 'pypi' && /[<>!~]/.test(spec)) return false
  return !version || version === 'latest' || version.trim() === installed
}

function newNames(
  label: string,
  specs: XWord[],
  env: Env,
  st: State,
  registry: Registry | undefined,
): string[] {
  const names: string[] = []
  for (const w of specs) {
    if (!w.dyn && ON_THIS_COMPUTER.test(w.text)) fromElsewhere(label, w.text, env, st)
    else if (w.dyn || !registry || !isInstalled(w.text, env, st, registry)) names.push(nameOf(w))
  }
  return names
}

/** A folder, an archive, or a package of the same workspace. */
const ON_THIS_COMPUTER = /^(?:$|\.|\/|~)|(?:^|@)(?:workspace|file|link|portal):|\.(?:whl|zip|tar\.gz)$/

/** npm install /tmp/x runs what is in that folder. */
export function fromElsewhere(label: string, path: string, env: Env, st: State): void {
  if (!path || /(?:^|@)workspace:/.test(path)) return
  const abs = resolvePath(path.replace(/^.*?(?:file|link|portal):(?:\/\/)?/, ''), env.cwd, st.ctx)
  if (!abs || !inProject(abs, st.ctx))
    add(st, `Installs from outside the project: ${snippet(path, 60)} (${label})`)
}

const nameOf = (w: XWord) => (w.dyn ? w.raw : w.text)
const shown = (names: string[]) => snippet(names.join(', '), 60)

/** For each tool the subcommands that add the packages named after them, and the options that take a value. */
const ADDING: Record<string, readonly [verb: RegExp, values?: ReadonlySet<string>]> = {
  // Composer takes every start of a command that fits only one.
  composer: [/^(?:(?:g\w* )?r(?:eq\w*)?|create-project)(?= |$)/, wordSet('-d --working-dir')],
  bundle: [
    /^(?:add|plugin install)\b/,
    wordSet('-v --version -g --group -s --source --require --git --github --branch --path'),
  ],
  dart: [/^pub (?:add|global activate)\b/, wordSet('-C --directory -s --source')],
  flutter: [/^pub (?:add|global activate)\b/, wordSet('-C --directory -s --source')],
  mix: [
    /^(?:(?:archive|escript|igniter)\.install)(?: (?:hex|git|github))?\b/,
    wordSet('--sha512 --app --organization'),
  ],
  cpan: [/^/, setOf('-j')],
  cpanm: [/^/, setOf('-l', '-L', '--mirror', '--local-lib')],
  luarocks: [/^install\b/, wordSet('--tree --server --lua-version')],
  rye: [/^(?:add|install|tools install)\b/, wordSet('--optional --features --path --git --url --pin')],
  vcpkg: [/^install\b/, wordSet('--triplet --host-triplet')],
  swift: [/^package add-dependency\b/, wordSet('--exact --branch --from --revision --to')],
  dub: [/^(?:add|run|fetch)\b/],
  paket: [/^add(?: nuget)?\b/, wordSet('--version --group --project')],
  expo: [/^install\b/],
  ng: [/^add\b/],
  nx: [/^add\b/],
  lerna: [/^add\b/],
  jsr: [/^(?:add|install|i)\b/],
  nypm: [/^(?:add|install|i)\b/],
  ni: [/^/],
  astro: [/^add\b/],
  sv: [/^add\b/],
  nuxi: [/^module add\b/],
  shadcn: [/^add\b/],
  storybook: [/^add\b/],
  vue: [/^add\b/],
  quasar: [/^ext add\b/],
  meteor: [/^add\b/],
  cordova: [/^plugin add\b/],
  ionic: [/^cordova plugin add\b/],
  devbox: [/^(?:global )?add\b/],
}

/** The rule for tools in this table. mix and swift share it with the rule for their languages. */
export function adds({ name, args, env, st }: Call): void {
  const [verb, values] = own(ADDING, name) ?? []
  const plain = parseFlags(args, values).positional
  const match = verb?.exec(words(plain).join(' '))?.[0]
  if (match === undefined) return
  const named = plain.slice(match ? match.split(' ').length : 0)
  // These two take one package. A folder or a version follows it.
  const packages = /^create-project|\.install/.test(match) ? named.slice(0, 1) : named
  addsPackages(`${name} ${match}`.trim(), packages, env, st, undefined)
}

/** Conda packages come with their channel, not from the registry of the project. */
function environmentRules({ name, args, a, env, st }: Call): void {
  const values = wordSet(`
    -n --name -p --prefix -c --channel --file --clone -f --feature --platform --manifest-path -r --root-prefix
    -s --spec -w --with
  `)
  const f = parseFlags(args, name === 'pixi' ? setOf(...values, '-e') : values)
  const plain = f.positional
  const match = /^(?:install|create|add|global install|env (?:create|update))\b/.exec(
    words(plain).join(' '),
  )?.[0]
  const label = `${name} ${match}`
  // For pixi, -f is a feature.
  if (match && name !== 'pixi')
    for (const list of valuesOf(f, 'f', 'file'))
      if (!/^\w+:\/\//.test(list)) fromElsewhere(label, list, env, st)
  if (match) addsPackages(label, plain.slice(match.split(' ').length), env, st, undefined)
  else if (name === 'pixi' && /^(?:exec|x)$/.test(a[0] ?? '')) {
    const own = parseFlags(args.slice(1), values, true)
    const specs = valuesOf(own, 's', 'spec', 'w', 'with').map(textWord)
    const named = specs.length ? specs : own.positional.slice(0, 1)
    runsPackages(`pixi ${a[0]}`, named, env, st, undefined)
  }
}

/** For each runner the subcommand in front of the program, if it has one. */
const RUNNING: Record<string, RegExp> = {
  cs: /^(?:launch|install)$/,
  coursier: /^(?:launch|install)$/,
  mint: /^(?:run|install)$/,
}

/** Programs that download what they are told to run: nlx, dnx, pkgx, jbang tool@account. */
function runs({ name, args, env, st }: Call): void {
  const verb = own(RUNNING, name)
  const [first, second] = parseFlags(args, setOf('-r', '--repos', '--deps', '--java'), !verb).positional
  const target = verb ? (verb.test(first?.text ?? '') ? second : undefined) : first
  // jbang hello.java is a file of the project.
  if (target && !(name === 'jbang' && !/[@:]/.test(target.text))) {
    runsPackages(verb ? `${name} ${first?.text}` : name, [target], env, st, undefined)
  }
}

/** tea +python.org python x.py */
function teaRules({ args, env, st }: Call): void {
  const packages = args.filter((w) => w.text.startsWith('+'))
  runsPackages('tea', packages, env, st, undefined)
}

/** nix run nixpkgs#x. A flake of the project starts with a dot or a slash. */
function nixRules({ args, a, env, st }: Call): void {
  const verb = a[0] ?? ''
  if (verb === 'profile') {
    if (/^(?:install|add|upgrade|remove)$/.test(a[1] ?? ''))
      add(st, `Installs software outside the project (nix profile ${a[1]})`)
    return
  }
  if (!/^(?:run|shell|develop|build)$/.test(verb)) return
  const command = args.findIndex((w) => /^(?:-c|--command)$/.test(w.text))
  const options = args.slice(1, command < 0 ? undefined : command)
  const flakes = parseFlags(options, setOf('--option', '-o', '--out-link'), verb === 'run').positional
  runsPackages(`nix ${verb}`, verb === 'run' ? flakes.slice(0, 1) : flakes, env, st, undefined)
}

function nixShellRules({ args, env, st }: Call): void {
  const at = args.findIndex((w) => /^(?:-p|--packages)$/.test(w.text))
  if (at < 0) return
  const rest = args.slice(at + 1)
  const end = rest.findIndex((w) => w.text.startsWith('-'))
  runsPackages('nix-shell -p', end < 0 ? rest : rest.slice(0, end), env, st, undefined)
}

/** mise use npm:x takes a package from a registry; node@22 and the like come from the makers of the language. */
export function miseRules({ args, env, st }: Pick<Call, 'args' | 'env' | 'st'>): void {
  const a = words(args)
  const verb = a[0] ?? ''
  if (/^plugins?$/.test(verb)) {
    if (/^(?:install|i|add|a)$/.test(a[1] ?? ''))
      add(st, 'Adds a mise plugin, which is code from the internet')
    return
  }
  if (!/^(?:use|u|install|i|exec|x)$/.test(verb)) return
  const dashes = a.indexOf('--')
  const options = args.slice(1, dashes < 0 ? undefined : dashes)
  const tools = parseFlags(options, wordSet('-C --cd -j --jobs -e --env -p --path -c --command')).positional
  const fromRegistry = tools.filter((w) => w.text.includes(':'))
  const label = `mise ${verb}`
  if (/^(?:exec|x)$/.test(verb)) runsPackages(label, fromRegistry, env, st, undefined)
  else addsPackages(label, fromRegistry, env, st, undefined)
}

function asdfRules({ a, st }: Call): void {
  if (a[0] === 'plugin-add' || (a[0] === 'plugin' && a[1] === 'add'))
    add(st, 'Adds an asdf plugin, which is code from the internet')
}

function editorRules({ name, args, st }: Call): void {
  const f = parseFlags(args, setOf('--install-extension'))
  for (const extension of valuesOf(f, 'install-extension'))
    add(st, `Installs an editor extension: ${shown([extension])} (${name})`)
}

/** Tools whose `install` is a task of the project, or fetches a browser from the makers of the tool. */
const OWN_INSTALL = wordSet(`
  make gmake just task rake ninja mage inv invoke nox tox ant bazel buck bazelisk playwright puppeteer
`)

/** Any program without a rule here that installs something by its name: vagrant plugin install x. */
export function installsByName({ name, args, env, st }: Call): void {
  if (OWN_INSTALL.has(name)) return
  const plain = parseFlags(args).positional
  const at = plain.findIndex((w) => /^(?:[\w-]+:)?install$/.test(w.text))
  const named = plain[at + 1]
  if (at < 0 || at > 1 || !named) return
  const verb = words(plain.slice(0, at + 1)).join(' ')
  addsPackages(`${name} ${verb}`, [named], env, st, undefined)
}
