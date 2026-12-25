// Rules for git: pushes, lost changes, rewritten history, options and hooks that run programs. Commands that bring in
// files from elsewhere are in git-imports.ts, settings in git-settings.ts.

import { checkDeletes, checkWriteTarget } from '../files/access'
import { isControlFile, isGitHook } from '../files/control-files'
import { display, inProject, resolvePath } from '../files/paths'
import { changedFiles } from '../files/written'
import { gitConfigCall, gitReadOnly, gitSubcommand, opensPager } from '../programs/git'
import { has, parseFlags, valuesOf } from '../shell/options'
import { joinArgs, textWord, words } from '../shell/words'
import { add } from '../state'
import { setOf, snippet } from '../text'
import type { Call, Env, RuleTable, State, XWord } from '../types'
import { gitImportRules } from './git-imports'
import { riskyGitOption, riskyGitSetting } from './git-settings'

export const GIT_RULES: RuleTable = [['git', gitRules]]

/** One git subcommand with its arguments, as words (`rest`) and as text (`r`). */
interface GitCall {
  sub: string
  rest: XWord[]
  r: string[]
  /** The folder it runs in, after git -C. */
  cwd: string | null
  env: Env
  st: State
}

function gitRules({ args, env, st, io }: Call): void {
  const { sub = '', rest, configs, dirs } = gitSubcommand(args)
  const cwd = dirs.reduce<string | null>((at, d) => (d.dyn ? null : resolvePath(d.text, at, st.ctx)), env.cwd)
  const call: GitCall = { sub, rest, r: words(rest), cwd, env, st }
  if (configs.some((c) => riskyGitOption(c, env, st))) {
    add(st, 'Sets git options that can run other programs (git -c)')
  }
  changedHook(sub, args, env, st)
  gitImportRules(sub, rest, cwd, env, st, io)
  outputFiles(call)
  globalOptions(args.slice(0, args.length - rest.length - (sub ? 1 : 0)), cwd, st)
  programOptions(call)
  remoteRequest(sub, rest, configs, args, st)
  remoteProgram(call)
  SUBCOMMANDS.get(sub)?.(call)
  // The helpers behind `git credential` print stored passwords: git credential-osxkeychain get.
  if (sub.startsWith('credential-') && call.r.some((x) => /^(?:get|store|erase)$/.test(x)))
    add(st, `Reads or changes stored git credentials (git ${snippet(sub, 40)})`)
}

const SUBCOMMANDS: ReadonlyMap<string, (call: GitCall) => void> = new Map([
  ['push', push],
  ['reset', reset],
  ['rm', remove],
  ['clean', clean],
  ['checkout', checkout],
  ['restore', restore],
  ['switch', switchBranch],
  ['branch', branch],
  ['stash', stash],
  ['filter-branch', rewriteHistory],
  ['filter-repo', rewriteHistory],
  ['update-ref', updateRef],
  ['reflog', reflog],
  ['config', config],
  ['credential', credential],
  ['bundle', bundle],
  ['daemon', serve],
  ['instaweb', serve],
  ['send-email', sendEmail],
  ['submodule', submodule],
  ['rebase', rebase],
  ['bisect', bisect],
])

function changedHook(sub: string, args: XWord[], env: Env, st: State): void {
  const hook = [...changedFiles(env, st).keys()].find(isGitHook)
  if (hook && sub && sub !== 'config' && !gitReadOnly(args, env, st)) {
    add(
      st,
      `Can run the git hook ${display(hook, st.ctx)}, which was changed in this conversation (git ${snippet(sub, 20)})`,
    )
  }
}

/** log/diff/show/format-patch --output write wherever they are told (~/.bashrc included). */
function outputFiles({ sub, r, env, st }: GitCall): void {
  for (let i = 0; i < r.length; i++) {
    const x = r[i] ?? ''
    const out =
      /^--output(?:-directory)?=(.+)$/.exec(x)?.[1] ??
      (/^--output(?:-directory)?$/.test(x) || (x === '-o' && /^(?:format-patch|archive)$/.test(sub))
        ? r[i + 1]
        : undefined) ??
      (sub === 'archive' ? /^-o(.+)$/.exec(x)?.[1] : undefined)
    if (out) checkWriteTarget(textWord(out), env, st)
  }
}

/** Options in front of the subcommand: git --exec-path=x --git-dir y status. */
function globalOptions(before: XWord[], cwd: string | null, st: State): void {
  if (before.some((w) => w.text.startsWith('--exec-path=')))
    add(st, 'Uses a git option that runs another program (--exec-path)')
  before.forEach((w, i) => {
    const dir = w.text === '--git-dir' ? before[i + 1]?.text : /^--git-dir=(.*)$/.exec(w.text)?.[1]
    const abs = dir === undefined ? undefined : resolvePath(dir, cwd, st.ctx)
    if (abs === null || (abs !== undefined && !inProject(abs, st.ctx)))
      add(st, 'Uses git settings from another folder, which can run programs (--git-dir)')
  })
}

function programOptions({ sub, rest, r, st }: GitCall): void {
  if (
    (sub === 'difftool' && r.some((x) => /^-[a-zA-Z]*x|^--ext/.test(x))) ||
    (sub === 'grep' && opensPager(rest))
  ) {
    add(st, `Uses a git option that runs another program (git ${sub})`)
  }
  if (/^(?:clone|init)$/.test(sub) && r.some((x) => /^--template(?:=|$)/.test(x)))
    add(st, `Uses a git template, which can hold hooks (git ${sub} --template)`)
}

/** Options that name the program git starts on the other machine, which can also be this one. */
function remoteProgram({ sub, r, st }: GitCall): void {
  if (!/^(?:clone|fetch|pull|push|ls-remote|archive)$/.test(sub)) return
  const option =
    r.find((x) => /^--(?:upload-pack|receive-pack|exec)(?:=|$)/.test(x)) ??
    // `git push -u` only sets the upstream; for clone it is --upload-pack.
    (sub === 'clone' ? r.find((x) => x === '-u') : undefined)
  if (option) add(st, `Uses a git option that runs another program (${option.replace(/=.*/, '')})`)
}

function push({ rest, st }: GitCall): void {
  add(st, 'Pushes commits to a remote (git push)')
  const f = parseFlags(rest, setOf('-o', '--push-option', '--repo', '--receive-pack', '--exec'))
  const refs = f.positional.slice(1)
  if (
    has(f, 'f', 'force') ||
    ['force-with-lease', 'force-if-includes', 'mirror', 'prune'].some((x) => f.long.has(x)) ||
    refs.some((w) => w.text.startsWith('+'))
  ) {
    add(st, 'Force-pushes, which can overwrite remote history')
  }
  if (has(f, 'd', 'delete') || refs.some((w) => w.text.startsWith(':'))) {
    add(st, 'Deletes remote branches or tags (git push --delete)')
  }
}

function reset({ r, st }: GitCall): void {
  if (r.includes('--hard') || r.includes('--merge') || r.includes('--keep'))
    add(st, 'Discards local changes (git reset --hard)')
}

function remove({ rest, env, st, cwd }: GitCall): void {
  const f = parseFlags(rest, setOf('--pathspec-from-file'))
  if (f.long.has('cached') || has(f, 'n', 'dry-run')) return
  if (has(f, 'f', 'force')) add(st, 'Deletes files even when they have local changes (git rm -f)')
  checkDeletes(f.positional, { ...env, cwd }, st, 'git rm')
}

function clean({ rest, st }: GitCall): void {
  const f = parseFlags(rest, setOf('-e', '--exclude'))
  if (has(f, 'f', 'force')) add(st, 'Deletes untracked files (git clean -f)')
}

function checkout({ rest, r, st }: GitCall): void {
  const f = parseFlags(rest, setOf('-b', '-B', '--orphan', '--conflict', '--pathspec-from-file'))
  const dd = r.indexOf('--')
  const paths = dd >= 0 ? r.slice(dd + 1) : words(f.positional).filter((x) => manyFiles([x]))
  if (
    has(f, 'f', 'force') ||
    f.long.has('pathspec-from-file') ||
    manyFiles(paths) ||
    (dd >= 0 && paths.length >= 3)
  ) {
    add(st, 'Discards local changes to files (git checkout)')
  }
}

function restore({ rest, st }: GitCall): void {
  const f = parseFlags(rest, setOf('-s', '--source', '--pathspec-from-file'))
  const worktree = has(f, 'W', 'worktree') || !has(f, 'S', 'staged')
  const paths = words(f.positional)
  if (worktree && (manyFiles(paths) || paths.length >= 3 || f.long.has('pathspec-from-file'))) {
    add(st, 'Discards local changes to many files (git restore)')
  }
}

function switchBranch({ r, st }: GitCall): void {
  if (r.some((x) => x === '-f' || x === '--force' || x === '--discard-changes')) {
    add(st, 'Discards local changes (git switch --discard-changes)')
  }
}

function branch({ rest, st }: GitCall): void {
  const f = parseFlags(rest)
  if (f.short.has('D') || (has(f, 'd', 'delete') && has(f, 'f', 'force'))) {
    add(st, 'Force-deletes a branch (git branch -D)')
  }
}

function stash({ r, st }: GitCall): void {
  if (r[0] === 'drop' || r[0] === 'clear') add(st, `Deletes stashed changes (git stash ${r[0]})`)
}

function rewriteHistory({ sub, st }: GitCall): void {
  add(st, `Rewrites git history (git ${sub})`)
}

function updateRef({ r, st }: GitCall): void {
  if (r.includes('-d')) add(st, 'Deletes git refs (git update-ref -d)')
}

function reflog({ r, st }: GitCall): void {
  if (r[0] === 'expire' || r[0] === 'delete') add(st, `Deletes reflog entries (git reflog ${r[0]})`)
}

function config({ rest, r, env, st }: GitCall): void {
  const { key, value, changes, file } = gitConfigCall(rest)
  if (!changes) return
  const fileAbs = file ? resolvePath(file, env.cwd, st.ctx) : null
  const outsideFile = fileAbs !== null && (!inProject(fileAbs, st.ctx) || isControlFile(fileAbs, st.ctx))
  if (outsideFile || r.some((x) => x === '--global' || x === '--system')) {
    add(st, 'Changes git settings outside the project (git config --global)')
  }
  if (r.some((x) => /^(?:--)?rename-section$/.test(x)))
    add(st, 'Renames a section of git settings (git config)')
  if (key?.dyn) add(st, 'Sets a git option whose name is only known at run time (git config)')
  else if (key && riskyGitSetting(key.text, value, env, st)) {
    add(st, `Sets a git option that can run other programs (${snippet(key.text, 60)})`)
  }
}

function credential({ r, st }: GitCall): void {
  if (/^(?:fill|approve|reject)$/.test(r[0] ?? ''))
    add(st, `Reads or changes stored git credentials (git credential ${r[0]})`)
}

function bundle({ rest, r, env, st }: GitCall): void {
  if (r[0] !== 'create') return
  const file = parseFlags(rest.slice(1)).positional[0]
  if (file && file.text !== '-') checkWriteTarget(file, env, st)
}

function serve({ sub, st }: GitCall): void {
  add(st, `Serves files over the network (git ${sub})`)
}

function sendEmail({ st }: GitCall): void {
  add(st, 'Sends email (git send-email)')
}

function submodule({ rest, r, env, st }: GitCall): void {
  if (r[0] !== 'foreach') return
  const f = parseFlags(rest.slice(1), new Set(), true)
  if (f.positional.length) st.walker.shellText(joinArgs(f.positional), env, st, 'git submodule foreach')
}

function rebase({ rest, env, st }: GitCall): void {
  const f = parseFlags(rest, setOf('-x', '--exec', '--onto', '-s', '--strategy', '-X', '--strategy-option'))
  for (const code of valuesOf(f, 'x', 'exec'))
    st.walker.shellText(textWord(code), env, st, 'git rebase --exec')
}

function bisect({ rest, r, env, st }: GitCall): void {
  if (r[0] === 'run' && rest.length > 1) st.walker.argv(rest.slice(1), env, st, { piped: false, prev: [] })
}

/** Data can leave inside the address or the headers of a fetch: git ls-remote "https://x/$(cat notes)". */
function remoteRequest(sub: string, rest: XWord[], configs: string[], args: XWord[], st: State): void {
  if (!/^(?:clone|fetch|pull|push|ls-remote|remote|submodule|archive)$/.test(sub)) return
  const address = rest.some(
    (w) => (w.dyn || w.sub) && (/:\/\/|^[\w.-]+@[\w.-]+:/.test(w.text) || (sub === 'ls-remote' && w.dyn)),
  )
  const header = configs.length > 0 && args.some((w) => w.dyn && /^(?:-c)?http\./i.test(w.text))
  if (address || header) add(st, `Builds a network request from values only known at run time (git ${sub})`)
}

/** Pathspecs that cover a lot of files: `.`, `*`, `:/`, directories, wildcards. */
function manyFiles(paths: string[]): boolean {
  return paths.some(
    (p) => p === '.' || p === '*' || p === ':/' || p === '..' || p.endsWith('/') || /[*?]/.test(p),
  )
}
