// Rules for package managers: packages added by name (new-packages.ts), installs outside the project or from unusual
// places, settings that run programs, publishing. Installing what the project lists already is quiet here;
// commands/project-code.ts looks at what it runs.

import { posix } from 'node:path'
import { checkRunsFetched } from '../code/run-code'
import { checkWriteTarget } from '../files/access'
import { MIGRATION_TOOLS } from '../programs/migrations'
import { AGENT_RUNTIMES, FORMATTERS } from '../programs/names'
import { OFF_REGISTRY, PM_VALUE, packageBin, packageManagerCall } from '../programs/package-managers'
import { keepsToItself, plainHost } from '../programs/requests'
import { firstPositional, has, parseFlags, valuesOf } from '../shell/options'
import { textWord, words } from '../shell/words'
import { add } from '../state'
import { own, setOf, snippet, wordSet } from '../text'
import type { Call, RuleTable, XWord } from '../types'
import { jsRules } from './interpreters'
import { addsPackages, addsUnknown, fromElsewhere, runsPackages } from './new-packages'

export const PACKAGE_RULES: RuleTable = [
  ['bun', bunRules],
  ['npm pnpm yarn', packageManagerRules],
  ['cargo', cargoRules],
  ['gem', gemRules],
  ['dotnet', dotnetRules],
  ['mvn mvnw', mavenRules],
  ['gradle gradlew', gradleRules],
  ['go', goRules],
  ['brew', brewRules],
  [
    `
    apt apt-get aptitude yum dnf zypper apk port snap flatpak pkg eopkg guix mas winget choco scoop
  `,
    systemPackageRules,
  ],
  ['pacman yay paru rpm dpkg nix-env', packageFlagRules],
  ['emerge xbps-install', ({ name, st }) => add(st, `Changes system packages (${name})`)],
]

function bunRules(call: Call): void {
  const { name, args, a, env, st, io } = call
  if (/^(?:-e|--eval|-p|--print)(?:=|$)/.test(a[0] ?? '')) {
    jsRules(name, args, env, st, io)
    return
  }
  packageManagerRules(call)
  // bun ../x.ts, bun run x.ts: a file, while a plain word is a script of package.json
  const { sub, rest } = packageManagerCall(name, args)
  const script = sub === 'run' ? parseFlags(rest, PM_VALUE.bun).positional[0] : textWord(sub)
  if (script && /[./]/.test(script.text)) checkRunsFetched(script, env, st, name, 'JavaScript')
}

/** One call of npm, pnpm, yarn or bun: the subcommand, and what comes behind it. */
interface ManagerCall extends Call {
  sub: string
  rest: XWord[]
}

function packageManagerRules(call: Call): void {
  const { name, args } = call
  let { sub, rest } = packageManagerCall(name, args)
  if (name === 'bun' && sub === 'pm') ({ sub, rest } = packageManagerCall(name, rest))
  // yarn workspace web add x, yarn workspaces foreach -A add x
  if (name === 'yarn' && sub === 'workspace') ({ sub, rest } = packageManagerCall(name, rest.slice(1)))
  if (name === 'yarn' && sub === 'workspaces' && rest[0]?.text === 'foreach') {
    const inner = rest.slice(1)
    const i = firstPositional(inner, wordSet('--from --include --exclude -j --jobs'))
    ;({ sub, rest } = packageManagerCall(name, inner.slice(i)))
  }
  const manager: ManagerCall = { ...call, sub, rest }
  if (managerSettings(manager) || publishing(manager)) return
  globalPackages(manager)
  namedProgram(manager)
  addedPackages(manager)
  offRegistry(manager)
}

/** Settings of the package manager and of package.json. True when that is all the command does. */
function managerSettings({ name, args, a, env, st, sub, rest }: ManagerCall): boolean {
  // npm config --global set, npm config --location project set
  const action =
    rest[firstPositional(rest, setOf('--location', '-L', ...(own(PM_VALUE, name) ?? [])))]?.text ?? ''
  const runsWith = a.find((x) => /^--(?:script-shell|userconfig|globalconfig|shell)(?:=|$)/.test(x))
  if (runsWith && sub !== 'config')
    add(st, `Changes which shell or settings run package scripts (${name} ${runsWith.replace(/=.*/s, '')})`)
  if ((sub === 'pkg' && /^(?:set|delete|fix)$/.test(action)) || sub === 'set-script') {
    const flags = parseFlags(args, own(PM_VALUE, name))
    const folder = valuesOf(flags, 'prefix', 'C', 'dir', 'cwd', 'workspace', 'w').pop()
    checkWriteTarget(textWord(posix.join(folder ?? '', 'package.json')), env, st)
    return true
  }
  if (
    (/^(?:config|c)$/.test(sub) && /^(?:set|edit|delete|rm|unset)$/.test(action)) ||
    (/^p?npm$/.test(name) && sub === 'set')
  ) {
    add(
      st,
      `Changes package manager settings, which can run programs on install (${name} config ${action || 'set'})`,
    )
    return true
  }
  // Both are JavaScript that every later run of yarn loads.
  if (name === 'yarn' && sub === 'plugin' && action === 'import')
    add(st, `Adds a yarn plugin: ${snippet(rest[1]?.text ?? '', 60)} (yarn plugin import)`)
  if (name === 'yarn' && sub === 'set' && action === 'version' && /[:/]/.test(rest[1]?.text ?? ''))
    add(st, 'Replaces yarn with a program from somewhere else (yarn set version)')
  return false
}

function publishing({ name, st, sub }: ManagerCall): boolean {
  if (!/^(?:publish|unpublish|deprecate|owner|dist-tag|token|access|team|adduser)$/.test(sub)) return false
  add(st, `Publishes or changes a package in a registry (${name} ${sub})`)
  return true
}

function globalPackages({ name, args, a, st, sub }: ManagerCall): void {
  const f = parseFlags(args, own(PM_VALUE, name))
  const global = has(f, 'g', 'global') || valuesOf(f, 'location', 'L').includes('global')
  if (global && /^(?:install|i|add|a|uninstall|remove|rm|un|update|up|upgrade|link)$/.test(sub))
    add(st, `Installs packages globally (${name} ${sub} -g)`)
  if (
    name === 'yarn' &&
    sub === 'global' &&
    /^(?:add|remove|upgrade)$/.test(a[a.indexOf('global') + 1] ?? '')
  )
    add(st, 'Installs packages globally (yarn global)')
}

/** `pnpm prisma ...` and `yarn run claude ...` start a program of the project by its name. */
function namedProgram({ name, env, st, io, sub, rest }: ManagerCall): void {
  const [first, ...tail] = sub === 'run' ? rest : [textWord(sub), ...rest]
  const bin = packageBin(first?.text ?? '')
  if (
    first &&
    name !== 'npm' &&
    (AGENT_RUNTIMES.has(bin) ||
      own(MIGRATION_TOOLS, bin) ||
      FORMATTERS.has(bin) ||
      PACKAGE_PROGRAMS.has(bin) ||
      bin === 'officemates')
  )
    st.walker.argv([{ ...first, text: bin }, ...tail], env, st, io)
}
/** Programs with rules of their own that are common in node_modules/.bin. */
const PACKAGE_PROGRAMS = wordSet(`
  node tsx ts-node rimraf del-cli trash shx cross-env cross-env-shell concurrently nodemon env-cmd dotenv
`)

function addedPackages({ name, env, st, io, sub, rest }: ManagerCall): void {
  const label = `${name} ${sub}`
  const named = parseFlags(rest, own(PM_VALUE, name)).positional
  if (ADDS.has(sub) || (name === 'bun' && sub === 'a')) {
    if (io.fromXargs && !named.length) addsUnknown(label, st)
    addsPackages(
      label,
      named.filter((w) => !OFF_REGISTRY.test(w.text)),
      env,
      st,
      'npm',
    )
  }
  if ((CREATES.has(sub) || (name === 'bun' && sub === 'c')) && named[0])
    runsPackages(label, [initializer(named[0])], env, st, 'npm')
}
/**
 * Subcommands that add the packages they name, or move them to another version. npm accepts every misspelling of
 * install.
 */
const ADDS = wordSet(`
  add install i in ins inst insta instal isnt isnta isntal isntall it install-test link ln update up upgrade udpate
`)
/** Subcommands that download a template and run it. */
const CREATES = wordSet('init create innit')

/** `npm init vite` runs create-vite, `npm init @scope` runs @scope/create. */
function initializer(w: XWord): XWord {
  const [, scope, name] = /^(@[^/@]+)?\/?([^/]*)$/.exec(w.text) ?? []
  if (w.dyn || (!scope && !name)) return w
  const bin = !name || name.startsWith('@') ? `create${name ?? ''}` : `create-${name}`
  return { ...w, text: scope ? `${scope}/${bin}` : bin }
}

/** Packages and code that come from another place than the usual registry. */
function offRegistry({ name, args, a, st, sub, rest }: ManagerCall): void {
  if (ADDS.has(sub)) {
    const other = a.find(
      (x, k) =>
        !/^--(?:registry|userconfig|cache|prefix|tag|otp|cwd|dir|filter)$/.test(a[k - 1] ?? '') &&
        OFF_REGISTRY.test(x),
    )
    if (other) add(st, `Installs a package from outside the registry (${name} ${sub} ${snippet(other, 40)})`)
  }
  if (ADDS.has(sub) || /^(?:ci|clean-install|ic)$/.test(sub)) {
    const registries = valuesOf(parseFlags(args, own(PM_VALUE, name)), 'registry')
    if (registries.some((x) => !keepsToItself(plainHost(x) ?? '')))
      add(st, `Installs packages from another registry (${name} --registry)`)
  }
  if (name === 'bun' && [sub, rest[0]?.text ?? ''].some((x) => /^https?:/.test(x)))
    add(st, 'Runs code downloaded from a URL (bun)')
  if (/^(?:view|v|info|show|search|install|i|add)$/.test(sub) && args.some((w) => w.sub && w.dyn))
    add(st, `Builds a network request from command output (${name} ${sub})`)
}

function cargoRules({ args, a, env, st }: Call): void {
  const sub = a[0] ?? ''
  if (/^(?:publish|yank|owner|login)$/.test(sub)) add(st, `Publishes or changes a package (cargo ${sub})`)
  else if (/^(?:install|binstall|quickinstall|install-update)$/.test(sub))
    add(st, `Installs software outside the project (cargo ${sub})`)
  else if (sub === 'generate') add(st, 'Runs a project template from the internet (cargo generate)')
  else if (sub === 'add') {
    const f = parseFlags(args.slice(1), CARGO_ADD_VALUE)
    if (f.values.has('git')) add(st, 'Installs a package from outside the registry (cargo add --git)')
    if (!f.values.has('path')) addsPackages('cargo add', f.positional, env, st, undefined)
    for (const path of valuesOf(f, 'path')) fromElsewhere('cargo add', path, env, st)
  }
}
const CARGO_ADD_VALUE = wordSet(`
  -F --features -p --package --manifest-path --lockfile-path --path --base --git --branch --tag --rev --registry
  --rename --target --color --config -Z -C
`)

/** gem takes every start of a command that fits only one: gem inst x. */
function gemRules({ args, a, env, st }: Call): void {
  const sub = a[0] ?? ''
  if (/^(?:push|yank|owner|signin)$/.test(sub)) add(st, `Publishes or changes a package (gem ${sub})`)
  else if (/^(?:i|inst\w*|uni\w*|upd\w*)$/.test(sub))
    add(st, `Installs software outside the project (gem ${sub})`)
  else if (/^exe\w*$/.test(sub)) {
    const f = parseFlags(args.slice(1), setOf('-v', '--version', '-g', '--gem'), true)
    const from = valuesOf(f, 'g', 'gem').map(textWord)
    runsPackages(`gem ${sub}`, from.length ? from : f.positional.slice(0, 1), env, st, undefined)
  }
}

function dotnetRules({ args, a, env, st }: Call): void {
  if (a[0] === 'nuget' && a[1] === 'push') add(st, 'Publishes a package (dotnet nuget push)')
  else if (a[0] === 'ef' && a[1] === 'database' && a[2] === 'drop') {
    add(st, 'Resets or drops a database (dotnet ef database drop)')
  }
  // dotnet add [project] package X, dotnet package add X, dotnet tool install X, dotnet tool exec X
  const plain = parseFlags(args, wordSet('-v --version -s --source -f --framework --project')).positional
  const line = words(plain).join(' ')
  const [verb] =
    /^(?:add (?:\S+ )??package|package add|tool (?:install|update|exec|execute)|new install)\b/.exec(line) ??
    []
  if (!verb) return
  const label = `dotnet ${verb.startsWith('add ') ? 'add package' : verb}`
  const named = plain.slice(verb.split(' ').length)
  if (/exec/.test(verb)) runsPackages(label, named.slice(0, 1), env, st, undefined)
  else addsPackages(label, named, env, st, undefined)
}

function mavenRules({ args, a, st }: Call): void {
  if (a.some((x) => x === 'deploy' || x === 'release:perform')) add(st, 'Publishes artifacts (mvn deploy)')
  // mvn org.example:tool-maven-plugin:1.0:run downloads that plugin and runs it.
  const plugin = parseFlags(args, wordSet('-f --file -pl --projects -s --settings')).positional.find((w) =>
    /^[\w-]+(?:\.[\w-]+)+:[\w.-]+:.*:?[\w-]+$/.test(w.text),
  )
  if (plugin && !/^org\.apache\.maven\.plugins:/.test(plugin.text))
    add(st, `Downloads and runs a Maven plugin by its name: ${snippet(plugin.text, 60)} (mvn)`)
}

function gradleRules({ a, st }: Call): void {
  if (a.some((x) => /^publish(?!ToMavenLocal)/.test(x))) add(st, 'Publishes artifacts (gradle publish)')
}

function goRules({ args, a, env, st }: Call): void {
  if (a[0] === 'install') add(st, 'Installs software outside the project (go install)')
  else if (a[0] === 'run' && a.some((x) => /^[\w.-]+\.[a-z]+\/.*@/.test(x)))
    add(st, 'Runs code downloaded from another repository (go run)')
  else if (a[0] === 'run') {
    const [target] = parseFlags(
      args.slice(1),
      wordSet('-C -tags -mod -modfile -exec -ldflags -gcflags -p'),
    ).positional
    if (target && /^[./~]/.test(target.text)) checkRunsFetched(target, env, st, 'go run')
  } else if (a[0] === 'get')
    addsPackages('go get', parseFlags(args.slice(1), setOf('-C')).positional, env, st, undefined)
  else if (
    a[0] === 'mod' &&
    a[1] === 'edit' &&
    a.some((x) => /^--?(?:require|replace|tool|toolchain)\b/.test(x))
  )
    checkWriteTarget(textWord('go.mod'), env, st)
}

function brewRules({ a, st }: Call): void {
  const sub = a[0] ?? ''
  if (
    /^(?:install|instal|reinstall|upgrade|uninstall|remove|rm|tap|untap|link|unlink|services|cleanup|autoremove|pin|cask)$/.test(
      sub,
    ) ||
    // brew bundle installs what a Brewfile lists.
    (sub === 'bundle' && !/^(?:list|check|dump|exec|env|edit)$/.test(a[1] ?? ''))
  )
    add(st, `Changes system packages (brew ${sub})`)
}

function systemPackageRules({ name, a, st }: Call): void {
  if (a.some((x) => CHANGES_PACKAGES.has(x))) add(st, `Changes system packages (${name})`)
}
const CHANGES_PACKAGES = wordSet(`
  install in localinstall reinstall remove rm purge upgrade dist-upgrade full-upgrade autoremove erase add del delete
  uninstall purchase package shell -i -e --install --uninstall
`)

/** pacman -S, rpm -ivh, dpkg -i, nix-env -iA */
function packageFlagRules({ name, args, a, st }: Call): void {
  const change =
    name === 'dpkg'
      ? /^(?:-[a-zA-Z]*[irP][a-zA-Z]*|--(?:install|remove|purge|unpack|configure))$/
      : name === 'rpm'
        ? /^(?:-[a-zA-Z]*[iUFe][a-zA-Z]*|--(?:install|upgrade|freshen|erase|reinstall))$/
        : name === 'nix-env'
          ? /^(?:-[a-zA-Z]*[ieu][a-zA-Z]*|--(?:install|uninstall|upgrade))$/
          : /^(?:-[SRU][a-z]*|--(?:sync|remove|upgrade))$/
  // rpm -qi only asks; yay without an option looks a name up and installs it.
  const asks = name === 'rpm' && a.some((x) => /^-[a-zA-Z]*[qV]|^--(?:query|verify)/.test(x))
  const installs = /^(?:yay|paru)$/.test(name) && !a.some((x) => x.startsWith('-')) && args.length > 0
  if ((!asks && a.some((x) => change.test(x))) || installs) add(st, `Changes system packages (${name})`)
}
