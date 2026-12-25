// Files that make programs act differently later: settings of agents, shells, git and CI (control files), and files
// that tell install, build and test commands what to run. Writing one is worth a question even inside the project.

import { wordSet } from '../text'
import type { Ctx } from '../types'
import { isInside } from './paths'

const CONTROL_NAMES = wordSet(`
  .bashrc .bash_profile .bash_login .bash_logout .profile .zshrc .zprofile .zshenv .zlogin .zlogout
  .cshrc .tcshrc .kshrc .envrc .gitconfig .mcp.json claude.md claude.local.md agents.md
  .officemates.json .curlrc .wgetrc authorized_keys config.fish .inputrc .yarnrc .yarnrc.yml .pnpmfile.cjs .pnpmfile.js
  .pre-commit-config.yaml .pre-commit-hooks.yaml lefthook.yml .lefthook.yml lefthook.yaml .huskyrc
  .gitattributes .gitmodules .tool-versions .mise.toml mise.toml .direnvrc .lessfilter .lesskey
  pyvenv.cfg pip.conf pip.ini .gitlab-ci.yml jenkinsfile .travis.yml azure-pipelines.yml
  bitbucket-pipelines.yml .drone.yml appveyor.yml .appveyor.yml cloudbuild.yaml cloudbuild.yml buildspec.yml
  .woodpecker.yml
`)
/** Folders whose files are run or read as settings automatically (also as the last path component: `cp x .claude`). */
const CONTROL_DIRS = wordSet(`
  .claude .codex .cursor .gemini .officemates .husky launchagents launchdaemons autostart .devcontainer
  .vscode .bashrc.d .zshrc.d .oh-my-zsh .zsh .bash_completion.d .githooks .git .idea .fleet .zed .nova
  .direnv .yarn .gradle .mvn .m2 .bundle .circleci .buildkite .woodpecker .gitea .forgejo
`)
/** Installed packages and virtual environments: their code runs whenever a program loads them. */
export const PACKAGE_DIRS = wordSet(`
  node_modules site-packages dist-packages .venv venv .virtualenv virtualenv .tox .nox __pypackages__
`)
/** Python runs these on every start (.pth files in site-packages, sitecustomize and usercustomize modules). */
const PYTHON_STARTUP = /\.pth$|^(?:site|user)customize\.py$/
const CONTROL_PAIRS: readonly [string, string][] = [
  ['.git', 'hooks'],
  ['.git', 'config'],
  ['.git', 'info'],
  ['.github', 'workflows'],
  ['.github', 'actions'],
  ['.gitlab', 'ci'],
  ['.config', 'systemd'],
  ['.config', 'git'],
  ['.config', 'fish'],
  ['.config', 'zsh'],
  ['.config', 'bash'],
  ['.config', 'environment.d'],
  ['.config', 'autostart'],
  ['.cargo', 'config'],
  ['.cargo', 'config.toml'],
  ['.local', 'bin'],
  ['.npm-global', 'bin'],
  ['.cargo', 'bin'],
  ['go', 'bin'],
  ['.bun', 'bin'],
  ['.deno', 'bin'],
  ['.volta', 'bin'],
]
/** Directories commonly on PATH: a file dropped there shadows real commands (`~/.local/bin/git`). */
export const PATH_DIRS = /^\/(?:usr\/local|opt\/homebrew|opt\/local)\/s?bin(?:\/|$)/
/** Shell startup files with a suffix: .zshrc.local, .bashrc.d-style includes, .profile.d. */
const RC_VARIANT = /^\.(?:bash|zsh|ksh|csh|tcsh)(?:rc|env|_profile|profile|_login|login)[._-]|^\.profile[._-]/

export const CONTROLS = 'which controls agent or shell behaviour'

/** Files that change how agents, shells, git or installed packages behave: risky to write even inside the project. */
export function isControlFile(abs: string, ctx?: Ctx): boolean {
  return controlReason(abs, ctx) !== undefined
}

/** Why writing this file makes programs act differently later, or undefined for an ordinary file. */
export function controlReason(abs: string, ctx?: Ctx): string | undefined {
  const comps = abs.toLowerCase().split('/').filter(Boolean)
  const b = comps[comps.length - 1] ?? ''
  if (CONTROL_NAMES.has(b) || RC_VARIANT.test(b)) return CONTROLS
  if (PYTHON_STARTUP.test(b)) return 'which Python runs every time it starts'
  if (PATH_DIRS.test(abs)) return CONTROLS
  if (ctx && isInside(abs, ctx.home)) {
    // ~/bin is on many PATHs; ~/.config/<tool>/... files are startup configuration.
    const rel = abs.slice(ctx.home.length + 1).toLowerCase()
    if (/^bin\//.test(rel)) return CONTROLS
  }
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i] ?? ''
    if (PACKAGE_DIRS.has(c)) return 'which programs load as installed package code'
    if (CONTROL_DIRS.has(c)) return CONTROLS
    for (const [a, z] of CONTROL_PAIRS) if (c === a && comps[i + 1] === z) return CONTROLS
  }
  return undefined
}

/**
 * Files that tell install, build and test tools what to run: package manifests and lockfiles, makefiles
 * and task files, test and tool configuration written as code, build scripts and database migrations.
 * Installs and CI run them later without anyone reading the change.
 */
const RUNS_LATER_NAMES = wordSet(`
  package.json package-lock.json npm-shrinkwrap.json yarn.lock pnpm-lock.yaml pnpm-workspace.yaml bun.lock
  bun.lockb deno.json deno.jsonc turbo.json nx.json lerna.json requirements.txt constraints.txt pipfile
  pipfile.lock poetry.lock uv.lock pdm.lock pyproject.toml setup.py setup.cfg conftest.py noxfile.py tox.ini
  pytest.ini gemfile gemfile.lock rakefile podfile makefile gnumakefile justfile .justfile taskfile.yml
  taskfile.yaml taskfile.dist.yml taskfile.dist.yaml build.gradle build.gradle.kts settings.gradle
  settings.gradle.kts gradle-wrapper.properties gradlew mvnw pom.xml build.sbt project.clj cmakelists.txt
  meson.build build.rs cargo.toml rust-toolchain rust-toolchain.toml build.zig mix.exs package.swift
  composer.json composer.lock directory.build.props directory.build.targets nuget.config .lintstagedrc
  .lintstagedrc.json .lintstagedrc.yaml .lintstagedrc.yml .simple-git-hooks.json project.pbxproj
`)
const RUNS_LATER_PATTERN =
  /^requirements[\w.-]*\.(?:txt|in)$|\.(?:config|conf)\.(?:[cm]?[jt]s|json)$|^\.[\w-]+rc\.(?:[cm]?js|ts)$|\.mk$|\.gemspec$|\.(?:cs|fs|vb)proj$|^(?:jest|vitest|playwright)\.setup\.|^setup-?tests?\.[cm]?[jt]sx?$|^(?:gulpfile|gruntfile)\.[cm]?[jt]s$/
/** Folders of database migrations and seed scripts, which deploy pipelines apply on their own. */
const MIGRATION_DIRS = wordSet('migrations migration migrate alembic seeds seeders')

export function runsLaterReason(abs: string): string | undefined {
  const comps = abs.toLowerCase().split('/').filter(Boolean)
  const b = comps[comps.length - 1] ?? ''
  if (RUNS_LATER_NAMES.has(b) || RUNS_LATER_PATTERN.test(b)) {
    return 'which tells install, build or test commands what to run'
  }
  if (comps.slice(0, -1).some((c) => MIGRATION_DIRS.has(c))) {
    return 'a database migration or seed that deploy tools run'
  }
  return undefined
}

/** Git hook files, and the files hook managers read to decide what a hook runs. */
export function isGitHook(abs: string): boolean {
  const comps = abs.toLowerCase().split('/').filter(Boolean)
  const b = comps[comps.length - 1] ?? ''
  if (
    /^\.?lefthook\.ya?ml$|^\.pre-commit-config\.yaml$|^\.lintstagedrc|^\.huskyrc|^\.simple-git-hooks\.json$/.test(
      b,
    )
  )
    return true
  return comps.some(
    (c, i) => c === '.husky' || c === '.githooks' || (c === 'hooks' && comps[i - 1] === '.git'),
  )
}
