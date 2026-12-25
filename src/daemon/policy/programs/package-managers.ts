// Reads the command lines of npm, pnpm, yarn and bun, and tells where a package comes from. The rules for package
// managers are in rules/packages.ts.

import { firstPositional } from '../shell/options'
import { words } from '../shell/words'
import { own, setOf, wordSet } from '../text'
import type { XWord } from '../types'

/**
 * Options that take a value. They may also come before the subcommand (npm --prefix web test). Each program has its
 * own: `-w web` names a workspace for npm, while pnpm's -w is a switch and the next word is something else.
 */
export const PM_VALUE: Record<string, Set<string>> = {
  npm: wordSet(`
    -C -L -c -m -w --access --also --audit-level --auth-type --before --ca --cache --cafile --call --cert --cidr --cpu
    --depth --editor --fetch-retries --fetch-timeout --globalconfig --https-proxy --include --install-strategy --key
    --libc --local-address --location --lockfile-version --loglevel --logs-dir --logs-max --maxsockets --message
    --node-options --noproxy --omit --only --os --otp --package --pack-destination --prefix --preid --proxy --reg
    --registry --save-prefix --scope --script-shell --shell --tag --user-agent --userconfig --viewer --workspace
  `),
  pnpm: wordSet(`
    -C -F --allow-build --changed-files-ignore-pattern --child-concurrency --config-dir --cpu --dir --filter
    --filter-prod --global-dir --hoist-pattern --libc --lockfile-dir --loglevel --modules-dir --network-concurrency
    --os --package --package-import-method --public-hoist-pattern --registry --reporter --resume-from --store-dir
    --test-pattern --virtual-store-dir --workspace-concurrency
  `),
  yarn: wordSet(`
    --cache-folder --cwd --global-folder --https-proxy --link-folder --mode --modules-folder --mutex
    --network-concurrency --network-timeout --otp --package --preferred-cache-folder --proxy --registry --use-yarnrc
  `),
  bun: wordSet(`
    -F -r --backend --ca --cache-dir --cafile --concurrent-scripts --cpu --cwd --env-file --filter --linker
    --minimum-release-age --network-concurrency --omit --os --preload --registry
  `),
}
/** Subcommands that run a package's program, as npx does. */
export const PACKAGE_EXEC: Record<string, Set<string>> = {
  npm: setOf('exec', 'x'),
  pnpm: setOf('exec', 'dlx'),
  yarn: setOf('exec', 'dlx'),
  bun: setOf('x'),
}
/**
 * Subcommands that only print, or change nothing the project runs. Everything else is a package script, an
 * install (which fires lifecycle scripts) or a program of the project.
 */
export const PM_QUIET: Record<string, Set<string>> = {
  npm: wordSet(`
    access adduser bin bugs c cache completion config deprecate diff dist-tag docs doctor explain
    find-dupes fund get help help-search home hook info init issues la list ll login logout ls org outdated
    owner ping pkg prefix profile query repo root s sbom se search set show star stars team token trust
    unpublish unstar v view whoami why
  `),
  pnpm: wordSet(`
    audit bin c cat-file cat-index config doctor env find-hash get help info init la licenses list ll login
    logout ls outdated ping root search self-update server set setup show store view whoami why
  `),
  yarn: wordSet(`
    audit bin cache config help info init licenses list login logout npm outdated owner policies tag team
    versions why
  `),
  bun: wordSet('audit discord help info init outdated pm repl upgrade why'),
}

interface PackageManagerCall {
  sub: string
  /** The options in front of the subcommand, and what comes behind it. */
  before: XWord[]
  rest: XWord[]
}

export function packageManagerCall(name: string, args: XWord[]): PackageManagerCall {
  const i = firstPositional(args, own(PM_VALUE, name) ?? setOf())
  const typed = args[i]?.text ?? ''
  return {
    sub: name === 'npm' ? npmCommand(typed) : typed,
    before: args.slice(0, i),
    rest: args.slice(i + 1),
  }
}

/** npm takes every start of a command that fits only one: `npm exe x` is `npm exec x`. */
function npmCommand(typed: string): string {
  if (!typed || NPM_COMMANDS.includes(typed)) return typed
  const fits = NPM_COMMANDS.filter((command) => command.startsWith(typed))
  return fits.length === 1 && fits[0] ? fits[0] : typed
}
const NPM_COMMANDS = [
  ...wordSet(`
    access add add-user adduser audit author bugs c cache ci cit clean-install clean-install-test completion config
    create ddp dedupe deprecate diff dist-tag dist-tags docs doctor edit exec explain explore find find-dupes fund get
    help help-search hlep home hook i ic in info init innit ins inst insta instal install install-ci-test
    install-clean install-test isnt isnta isntal isntall isntall-clean issues it la link list ll ln login logout ls
    ogr org outdated owner pack ping pkg prefix profile prune publish query r rb rebuild remove repo restart rm root
    rum run run-script s sbom se search set set-script show shrinkwrap sit star stars start stop t team test token
    tst udpate un uninstall unlink unpublish unstar up update upgrade urn v verison version view whoami why x
  `),
]

/** `npm run <script>`, `yarn <script>`: the script's name, or undefined for installs and queries. */
export function packageScript(name: string, args: XWord[]): string | undefined {
  const { sub, rest } = packageManagerCall(name, args)
  if (/^(?:run|run-script|rum|urn)$/.test(sub)) {
    return rest[firstPositional(rest, own(PM_VALUE, name) ?? setOf())]?.text
  }
  // yarn workspace web migrate, yarn workspaces foreach run migrate
  if (name === 'yarn' && /^workspaces?$/.test(sub))
    return words(rest)
      .filter((x) => !x.startsWith('-'))
      .pop()
  return name === 'npm' || !sub || own(PM_QUIET, name)?.has(sub) ? undefined : sub
}

/** What a package manager call runs, as a label: `npm test`, `npm run dev`, `yarn install`. */
export function packageManagerRun(name: string, args: XWord[]): string | undefined {
  const { sub, rest } = packageManagerCall(name, args)
  if (!sub)
    return name === 'yarn' && !args.some((w) => /^--?(?:v|version|h|help)$/.test(w.text))
      ? 'yarn install'
      : undefined
  if (/^(?:run|run-script|rum|urn)$/.test(sub)) {
    const script = packageScript(name, args)
    return script ? `${name} run ${script}` : undefined
  }
  if (name === 'npm' && sub === 'audit') return rest[0]?.text === 'fix' ? 'npm audit fix' : undefined
  if (name === 'npm' && sub === 'version' && !rest.length) return undefined
  if (name === 'bun' && sub === 'pm' && /^(?:trust|pack|version)$/.test(rest[0]?.text ?? ''))
    return `bun pm ${rest[0]?.text}`
  return own(PM_QUIET, name)?.has(sub) ? undefined : `${name} ${sub}`
}

/** Binaries of packages that are agent runtimes (npx @anthropic-ai/claude-code -> claude). */
const PACKAGE_BINS: Record<string, string> = {
  '@anthropic-ai/claude-code': 'claude',
  '@openai/codex': 'codex',
  '@google/gemini-cli': 'gemini',
  'opencode-ai': 'opencode',
  '@sourcegraph/amp': 'amp',
  '@qwen-code/qwen-code': 'qwen',
  '@charmland/crush': 'crush',
  '@github/copilot': 'copilot',
  'aider-chat': 'aider',
}

/** `pkg@1.2.3` and `@scope/pkg@latest` -> the binary the runner starts. */
export function packageBin(spec: string): string {
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@')
  const name = at > 0 ? spec.slice(0, at) : spec
  return own(PACKAGE_BINS, name) ?? (name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name)
}

/** A package named by a URL, a git host or an archive (also behind a name: x@github:a/b). */
export const OFF_REGISTRY =
  /^(?:(?:@[\w.-]+\/)?[\w.-]+@)?(?:https?:|git\+|git:|git@|ssh:|github:|gitlab:|bitbucket:|gist:|file:)|\.tgz$|^[A-Za-z0-9][\w.-]*\/[\w.-]+(?:#.*)?$/

/** Python code named by a URL or repository, also as `name @ url`. */
export const PY_URL = /(?:^|@\s*)(?:git\+|hg\+|svn\+|bzr\+|https?:\/\/|ssh:\/\/|file:|\/dev\/(?:fd\/|stdin$))/
export const PY_INDEX =
  /^(?:--pip-args=)?(?:-i|--(?:default-)?index(?:-url)?|--extra-index-url|-f|--find-links|--trusted-host)(?:=|$)/
