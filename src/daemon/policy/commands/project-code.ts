// Finds commands that run the project's own code (tests, builds, scripts, interpreters). That is ordinary work and
// only risky after files of the project changed in this conversation, because the code may load what was written.

import { posix } from 'node:path'
import { outsideCode } from '../code/run-code'
import { PACKAGE_DIRS, runsLaterReason } from '../files/control-files'
import { display, inProject, isInside, isTempPath, resolvePath } from '../files/paths'
import { extOf } from '../files/secrets'
import { changedFiles, writtenContent } from '../files/written'
import { programFiles } from '../programs/file-args'
import {
  inlineCode,
  NODE_EVAL,
  NODE_VALUE,
  pythonInvocation,
  SCRIPT_LANG,
  shellInvocation,
} from '../programs/interpreters'
import { AGENT_RUNTIMES, commandName, DASH_V_VERSION, READ_ONLY_CMDS, SHELLS } from '../programs/names'
import { PM_QUIET, packageManagerRun } from '../programs/package-managers'
import { firstPositional } from '../shell/options'
import { words } from '../shell/words'
import { add } from '../state'
import { own, setOf, snippet, wordSet } from '../text'
import type { Env, IO, State, XWord } from '../types'

/** Tools that run project files or load a configuration file written as code, whatever their arguments. */
const LOADS_PROJECT_CODE = wordSet(`
  vitest jest mocha ava jasmine tap playwright cypress karma nyc c8 wdio testcafe eslint prettier stylelint
  commitlint lint-staged knip webpack webpack-cli vite rollup rolldown next nuxt nuxi astro parcel tsup tsdown
  unbuild rspack rsbuild gatsby remix react-router react-scripts svelte-kit ng nx turbo lerna gulp grunt babel
  postcss tailwindcss storybook start-storybook semantic-release release-it expo metro electron electron-forge
  electron-builder hardhat graphql-codegen typedoc docusaurus vitepress vuepress eleventy zx nodemon
  concurrently prisma drizzle-kit knex sequelize sequelize-cli typeorm pytest py.test tox nox flake8 pylint
  mypy coverage behave locust sphinx-build mkdocs invoke inv fab scrapy celery uvicorn gunicorn hypercorn
  streamlit jupyter ipython alembic flask django-admin manage.py dbt pre-commit lefthook husky rake rspec
  cucumber rails rubocop guard jekyll fastlane pod cap phpunit pest phpstan psalm php-cs-fixer rector artisan
  make gmake just task go-task mage gradle gradlew mvn mvnw sbt lein ant bazel buck buck2 java kotlin scala clj
  groovy cmake ctest ninja meson scons zig flutter dart elixir iex escript julia tclsh expect runhaskell stack
  cabal watchexec forever bats fastapi nix-build nix-shell
`)
/** Build tools and language runners: subcommands that run none of the project's code. */
const QUIET_SUBCOMMANDS: Record<string, Set<string>> = {
  cargo: wordSet(`
    add clean fetch fmt generate-lockfile help info init locate-project login logout metadata new owner pkgid
    remove report rm search tree update vendor verify-project version yank
  `),
  go: wordSet('bug clean doc env fix fmt get help list mod telemetry version work'),
  dotnet: wordSet('help new nuget sdk sln'),
  swift: wordSet('help sdk'),
  mix: wordSet('help hex.info hex.outdated hex.search'),
  composer: wordSet(`
    about audit browse config depends diagnose fund help info licenses list outdated prohibits search show
    status suggests validate why why-not
  `),
  deno: wordSet(`
    add check clean completions doc eval fmt help info init lint outdated remove repl types upgrade
  `),
  bundle: wordSet('config help version'),
  poetry: wordSet('about cache check config env help list search self show source version'),
  uv: wordSet('cache export help python self tool tree version'),
  pdm: wordSet('cache config help info list outdated search self show use venv'),
  pipenv: wordSet('graph help requirements'),
  hatch: wordSet('config help version'),
  terraform: wordSet(
    'fmt get graph help login logout metadata output providers show state version workspace',
  ),
  pulumi: wordSet('about config help login logout org plugin schema stack version whoami'),
  nix: wordSet('flake fmt hash help log path-info profile registry search store why-depends'),
  mise: wordSet(`
    activate cache completion config current doctor env help install latest ls list ls-remote outdated plugins
    prune registry search settings trust uninstall upgrade use version where which
  `),
}
/** Checkers and formatters whose configuration is plain data. */
const NO_PROJECT_CODE = wordSet(`
  tsc tsgo vue-tsc biome oxlint oxfmt dprint markdownlint ruff black isort pyright basedpyright shellcheck
  shfmt hadolint actionlint yamllint
`)

const NODE_LOADS = /^(?:-r|--require|--import|--loader|--experimental-loader|--test|--run|--watch)(?:=|$)/

/**
 * A short label (`npm test`, `./run.sh`) when the command runs the project's own code or a tool that loads
 * it, else undefined.
 */
export function projectRunner(
  name: string,
  first: XWord,
  args: XWord[],
  env: Env,
  st: State,
  io: IO,
): string | undefined {
  if (!first.text.includes('/')) return namedRunner(name, args, env, st, io) ?? undefined
  const abs = resolvePath(first.text, env.cwd, st.ctx)
  // A file of the project is project code whatever it is called; installed packages go by their name.
  if (abs === null || inProject(abs, st.ctx) || isTempPath(abs)) {
    const installed = abs?.split('/').some((c) => PACKAGE_DIRS.has(c))
    if (!installed) return first.text
    if (NO_PROJECT_CODE.has(name)) return undefined
    const known = namedRunner(name, args, env, st, io)
    return known === null ? first.text : known
  }
  return namedRunner(name, args, env, st, io) ?? undefined
}

/** npx x, poetry run x: a program this file does not know is taken for one that loads project code. */
export function checkPackagedRun(wrapper: string, argv: XWord[], env: Env, st: State, io: IO): void {
  const bin = argv[0]
  if (!bin || bin.dyn || bin.text.includes('/')) return
  const name = commandName(bin.text)
  if (NO_PROJECT_CODE.has(name) || READ_ONLY_CMDS.has(name) || AGENT_RUNTIMES.has(name)) return
  if (namedRunner(name, argv.slice(1), env, st, io) !== null) return
  checkProjectRun(`${wrapper} ${name}`, argv, st.ran, env, st)
}

/** projectRunner by program name: a label, undefined when it runs no project code, null for unknown programs. */
function namedRunner(name: string, args: XWord[], env: Env, st: State, io: IO): string | undefined | null {
  const a = words(args)
  const versionOnly = a.length === 1 && /^(?:--?version|-V)$/.test(a[0] ?? '')
  if (versionOnly || (a.length === 1 && a[0] === '-v' && (DASH_V_VERSION.has(name) || name === 'make'))) {
    return undefined
  }
  const sub = a[0] && !/^[-+]/.test(a[0]) ? a[0] : ''
  const label = sub ? `${name} ${sub}` : name
  if (LOADS_PROJECT_CODE.has(name)) {
    const lists =
      (name === 'just' || name === 'task') && a.some((x) => /^(?:-l|--list|--list-all|--summary)$/.test(x))
    return lists ? undefined : label
  }
  if (own(PM_QUIET, name)) {
    const code =
      name === 'bun' ? args[a.findIndex((x) => /^(?:-e|--eval|-p|--print)$/.test(x)) + 1] : undefined
    if (code && code !== args[0])
      return inlineLoads('JavaScript', code.text, env, st) ? `${name} -e` : undefined
    return packageManagerRun(name, args)
  }
  if (name === 'deno' && sub === 'eval') {
    return inlineLoads('JavaScript', a.slice(1).join(' '), env, st) ? 'deno eval' : undefined
  }
  if (name === 'uv' && sub === 'pip')
    return /^(?:install|sync)$/.test(a[1] ?? '') ? `uv pip ${a[1]}` : undefined
  const quiet = own(QUIET_SUBCOMMANDS, /^(?:tofu|terragrunt)$/.test(name) ? 'terraform' : name)
  if (quiet) {
    // Options such as --manifest-path take values, so the first word may not be the subcommand.
    const word = a.find((x) => !/^[-+]/.test(x))
    return word && !quiet.has(word) ? `${name} ${word}` : undefined
  }
  if (name === 'pip') return /^(?:install|wheel)$/.test(sub) ? label : undefined
  if (name === 'docker' || name === 'docker-compose' || name === 'podman-compose') {
    // A build runs the Dockerfile, a compose file can mount host folders and start anything.
    if (name === 'docker' && (sub === 'build' || (sub === 'buildx' && a[1] === 'build')))
      return 'docker build'
    const compose = name !== 'docker' ? a : a[0] === 'compose' ? a.slice(1) : []
    const verb = compose.find((x) => /^(?:up|run|create|start|watch)$/.test(x))
    return verb ? `${name === 'docker' ? 'docker compose' : name} ${verb}` : undefined
  }
  if (name === 'pm2') return /^(?:start|restart|reload)$/.test(sub) ? label : undefined
  if (/^(?:[gmn]?awk|g?sed)$/.test(name))
    return a.some((x) => /^-f|^--file/.test(x)) ? `${name} -f` : undefined
  return interpreterRun(name, args, env, st, io)
}

/** Interpreters: a script file, a module, an option that loads a file, or inline code that imports one. */
function interpreterRun(name: string, args: XWord[], env: Env, st: State, io: IO): string | undefined | null {
  const a = words(args)
  const stdin = io.stdinFile ? `${name} < ${display(io.stdinFile, st.ctx)}` : undefined
  if (name === 'source' || name === '.') return args[0] && !args[0].proc ? `${name} ${a[0]}` : stdin
  if (SHELLS.has(name)) {
    const run = shellInvocation(args)
    if (run.startup) return `${name} ${run.startup.text}`
    if (run.code) return undefined
    return run.script && !run.script.proc ? `${name} ${run.script.text}` : stdin
  }
  if (name === 'python') {
    const run = pythonInvocation(args)
    if (run.module) return pythonModuleRun(run.module, words(run.rest))
    const code = run.code?.text ?? (run.script && run.script.text !== '-' ? undefined : io.stdinText)
    if (code !== undefined) return inlineLoads('Python', code, env, st) ? 'python -c' : undefined
    return run.script && run.script.text !== '-'
      ? `python ${run.script.text}`
      : (itemsLabel(name, io) ?? stdin)
  }
  const isNode = name === 'node' || name === 'tsx' || name === 'ts-node'
  const lang = own(SCRIPT_LANG, name)
  if (!isNode && !lang) return null
  const loads = a.findIndex((x) =>
    isNode ? NODE_LOADS.test(x) : /^-[rIMmdl]./.test(x) || /^-[rIMl]$/.test(x),
  )
  const evalAt = a.findIndex((x) => (isNode ? NODE_EVAL.test(x) : lang?.flag.test(x)))
  if (loads >= 0 && loads !== evalAt) {
    const next = a[loads + 1]
    return `${name} ${a[loads]}${next && !next.startsWith('-') ? ` ${next}` : ''}`
  }
  if (evalAt >= 0) {
    const code = lang
      ? inlineCode(lang, args, evalAt)?.text
      : /^--(?:eval|print)=/.test(a[evalAt] ?? '')
        ? a[evalAt]
        : a[evalAt + 1]
    return inlineLoads(isNode ? 'JavaScript' : name, code ?? '', env, st)
      ? `${name} ${a[evalAt]?.replace(/=.*/s, '')}`
      : undefined
  }
  const script = args[firstPositional(args, isNode ? NODE_VALUE : setOf())]
  if (script && script.text !== '-') return `${name} ${script.text}`
  if (io.stdinText !== undefined) {
    return inlineLoads(isNode ? 'JavaScript' : name, io.stdinText, env, st) ? `${name} -` : undefined
  }
  return itemsLabel(name, io) ?? stdin
}

/** `ls *.js | xargs node`: the script names come from another command. */
const itemsLabel = (name: string, io: IO) => (io.perItem ? `${name} on listed files` : undefined)

/** Standard library modules that work on data and load nothing from the project. */
const PYTHON_DATA_MODULES = wordSet(`
  json.tool http.server SimpleHTTPServer venv zipfile tarfile gzip base64 calendar this platform sysconfig
  ensurepip tabnanny tokenize ast dis py_compile compileall
`)

function pythonModuleRun(module: string, rest: string[]): string | undefined {
  if (module === 'pip')
    return /^(?:install|wheel)$/.test(rest[0] ?? '') ? `python -m pip ${rest[0]}` : undefined
  return PYTHON_DATA_MODULES.has(module) || NO_PROJECT_CODE.has(module) ? undefined : `python -m ${module}`
}

/** Standard library modules common in one-liners; importing anything else may load project code. */
const PYTHON_STDLIB = wordSet(`
  __future__ abc argparse array ast base64 binascii bisect calendar cmath collections colorsys configparser
  contextlib copy csv dataclasses datetime decimal difflib email enum fractions functools getpass glob gzip
  hashlib heapq hmac html http inspect io ipaddress itertools json keyword locale logging math mimetypes
  operator os pathlib pickle platform pprint queue random re secrets shlex shutil signal site socket sqlite3
  ssl stat statistics string struct subprocess sys sysconfig tarfile tempfile textwrap threading time
  timeit tomllib traceback types typing unicodedata unittest urllib uuid warnings xml zipfile zlib zoneinfo
`)
/** require('./x'), import('../x'), from '/x', and loads whose target is computed. */
const JS_LOADS =
  /\b(?:require|import|from|register)\s*(?:\(\s*)?['"`](?:\.{0,2}\/|file:)|\b(?:require|import)\s*\(\s*[^'"`\s)]|\bcreateRequire\b/
/** Perl, Ruby, PHP, Lua and R: any statement that loads another file. */
const SCRIPT_LOADS =
  /\b(?:require(?:_relative|_once)?|include(?:_once)?|load(?:file)?|dofile|autoload|source|do)\b\s*(?:\(\s*)?['"][^'"]*[/.]|\buse\s+lib\b/

/** True when inline code (-e, -c, stdin) loads modules that can be files of the project. */
function inlineLoads(lang: string, code: string, env: Env, st: State): boolean {
  if (lang === 'JavaScript') return JS_LOADS.test(code)
  if (lang !== 'Python') return SCRIPT_LOADS.test(code)
  if (/\b(?:runpy|importlib|__import__)\b|\bexec\s*\(\s*open\b/.test(code)) return true
  // A project file named json.py is what `import json` loads.
  const written = new Set(
    [...changedFiles(env, st).keys()].map((p) => posix.basename(p).replace(/\.py$/, '')),
  )
  return pythonImports(code).some((m) => !PYTHON_STDLIB.has(m) || written.has(m))
}

/** Top-level names imported by Python code: `import a.b as c, d` and `from e.f import g` give a, d, e. */
function pythonImports(code: string): string[] {
  const out: string[] = []
  for (const line of code.split(/[;\n]/)) {
    const m = /\b(from|import)\s+([^\n]*)/.exec(line)
    if (!m?.[2]) continue
    const modules = m[1] === 'from' ? [m[2]] : m[2].split(',')
    for (const x of modules) {
      const top = /^\s*(\w*)/.exec(x)?.[1]
      out.push(top || '.')
    }
  }
  return out
}

/** Text, styles, images and spreadsheets: no program loads them as code. */
const NOT_CODE = wordSet('.md .txt .rst .adoc .css .png .jpg .jpeg .gif .webp .svg .ico .csv .pdf')

/**
 * Changed files a runner started here can load: files of the project, and elsewhere those under (or above)
 * the working directory and the paths the command names (/tmp/r after a clone, --config /tmp/x.js).
 */
function changedCode(argv: XWord[], ran: ReadonlySet<string>, env: Env, st: State): string[] {
  const { ctx } = st
  const changed = changedFiles(env, st)
  if (!changed.size) return []
  const near = env.cwd ? [env.cwd] : []
  for (const w of argv) {
    const t = w.text.startsWith('-') && w.text.includes('=') ? w.text.slice(w.text.indexOf('=') + 1) : w.text
    const abs = w.dyn || !t || t.startsWith('-') ? null : resolvePath(t, env.cwd, ctx)
    if (abs) near.push(abs)
  }
  const programs = programFiles(argv).map((x) => resolvePath(x, env.cwd, ctx))
  const reaches = (p: string) =>
    env.cwd === null ||
    p === ctx.projectRoot ||
    inProject(p, ctx) ||
    // -r ./hook names hook.js
    near.some((n) => isInside(p, n) || isInside(n, p) || p.startsWith(`${n}.`))
  return [...changed]
    .filter(([p, content]) => {
      const text = NOT_CODE.has(extOf(posix.basename(p)).toLowerCase()) && !runsLaterReason(p)
      if (p !== ctx.projectRoot && text && !programs.includes(p)) return false
      // checkRunsPath reviewed the script itself, line by line.
      if (content !== null && (ran.has(p) || st.scripts.has(p))) return false
      return reaches(p)
    })
    .map(([p]) => p)
}

/** For each program the options that name the folder or file its code comes from: make -C ../other. */
const CODE_FROM: readonly (readonly [programs: ReadonlySet<string>, options: RegExp])[] = [
  [wordSet('npm'), /^--prefix$/],
  [wordSet('pnpm'), /^(?:-C|--dir)$/],
  [wordSet('yarn bun'), /^--cwd$/],
  [wordSet('make gmake'), /^(?:-[Cf]|--directory|--(?:make)?file)$/],
  [wordSet('just'), /^(?:-[fd]|--justfile|--working-directory)$/],
  [wordSet('task go-task'), /^(?:-[td]|--taskfile|--dir)$/],
  [wordSet('go'), /^-C$/],
  [wordSet('cargo'), /^(?:-C|--manifest-path)$/],
  [wordSet('uv'), /^--(?:directory|project)$/],
  [wordSet('poetry'), /^(?:-[CP]|--directory|--project)$/],
  [wordSet('pdm'), /^(?:-p|--project)$/],
  [wordSet('composer'), /^(?:-d|--working-dir)$/],
  [wordSet('gradle gradlew'), /^(?:-[pIb]|--project-dir|--init-script|--build-file)$/],
  [
    wordSet('mvn mvnw rake docker docker-compose podman-compose'),
    /^(?:-f|--(?:rake)?file|--project-directory)$/,
  ],
  [wordSet('dotnet'), /^--project$/],
  [wordSet('java kotlin scala groovy'), /^(?:-cp|-jar|--?class-?path|--module-path)$/],
  [wordSet('sed gsed'), /^(?:-f|--file)$/],
  [wordSet('eslint jest vitest vite webpack rollup playwright pytest stylelint'), /^-c$/],
]
const CODE_FROM_ANY = /^--(?:config|config-file|root|root-?dir|require|import|loader)$/i
/** Test runners whose arguments are the files to run. */
const RUNS_ITS_ARGUMENTS = wordSet('pytest py.test rspec mocha ava tap bats jasmine phpunit')

/** The places this run takes code from: the current folder, and what the options and arguments name. */
function codePlaces(argv: XWord[], env: Env, st: State): string[] {
  const name = commandName(argv[0]?.text ?? '')
  const options = CODE_FROM.find(([programs]) => programs.has(name))?.[1]
  const named = argv.slice(1).filter((w, i) => {
    const before = argv[i]?.text ?? ''
    const option = /^(--[\w-]+)=/.exec(w.text)?.[1] ?? before
    if (w.dyn) return false
    if (options?.test(option) || CODE_FROM_ANY.test(option)) return true
    return RUNS_ITS_ARGUMENTS.has(name) && !w.text.startsWith('-') && !before.startsWith('-')
  })
  const places = named.map((w) => resolvePath(w.text.replace(/^--[\w-]+=/, ''), env.cwd, st.ctx))
  return [env.cwd, ...places].filter(
    (abs) => abs !== null && writtenContent(abs, env, st) === undefined,
  ) as string[]
}

/**
 * Project code is about to run. It can load whatever was written earlier, so any changed code file makes it
 * risky, and a job in the background can also load what is written after this check.
 */
export function checkProjectRun(
  label: string,
  argv: XWord[],
  ran: ReadonlySet<string>,
  env: Env,
  st: State,
): void {
  const run = snippet(label, 40)
  if (!st.reasons.some((r) => r.startsWith('Runs code from outside the project')))
    for (const abs of codePlaces(argv, env, st)) outsideCode(abs, run, st)
  const changed = changedCode(argv, ran, env, st)
  const latest = changed[changed.length - 1]
  if (latest !== undefined && !st.reasons.some((r) => r.startsWith('Runs project code ('))) {
    const file = latest === st.ctx.projectRoot ? 'the project folder' : display(latest, st.ctx)
    const what = changed.length > 1 ? `${file} and ${changed.length - 1} more were` : `${file} was`
    add(st, `Runs project code (${run}) after ${what} changed in this conversation`)
  }
  if (st.background) {
    add(st, `Starts project code in the background (${run}), which can also run files changed later`)
  }
}
