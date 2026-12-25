// git commands that change the checkout from somewhere else: pull, merge, checkout of another branch, clone, apply.
// Files from another machine ask; files from a local branch only count as changed, for later runs of project code.

import { posix } from 'node:path'
import { checkWriteTarget } from '../files/access'
import { markCheckout } from '../files/written'
import { parseFlags, valuesOf } from '../shell/options'
import { textWord, words } from '../shell/words'
import { add } from '../state'
import { setOf, wordSet } from '../text'
import type { Env, IO, State, XWord } from '../types'
import { riskyGitOption } from './git-settings'
import { applyPatch } from './patches'
import { reportRequest } from './requests'

const UNREVIEWED = 'Brings in files nobody here has reviewed'

/** git subcommands that change the files of the checkout from somewhere else. */
export function gitImportRules(
  sub: string,
  rest: XWord[],
  cwd: string | null,
  env: Env,
  st: State,
  io: IO,
): void {
  const how = `git ${sub}`
  const r = words(rest)
  if (r.some((x) => /^--(?:abort|continue|skip|quit|edit-todo|show-current-patch)(?:=|$)/.test(x))) return
  switch (sub) {
    case 'pull':
      bringsFiles(how, cwd, env, st)
      return
    case 'ls-remote':
      asksRemote(parseFlags(rest, setOf('-o', '--server-option', '--sort')).positional[0], how, st)
      return
    case 'archive':
      for (const remote of valuesOf(parseFlags(rest), 'remote')) asksRemote(textWord(remote), how, st)
      return
    case 'fetch': {
      const pos = parseFlags(
        rest,
        setOf('--depth', '-o', '--server-option', '-j', '--jobs', '--refmap'),
      ).positional
      if (pos[0] && !pos[0].dyn) env.remotes.add(pos[0].text)
      asksRemote(pos[0], how, st)
      // `git fetch origin x:y` writes the local branch y, which a later checkout trusts.
      if (pos.slice(1).some((w) => /:(?!refs\/remotes\/)./.test(w.text))) bringsFiles(how, cwd, env, st)
      return
    }
    case 'remote':
      if (r[0] === 'add' || r[0] === 'set-url') {
        const [name, url] = parseFlags(rest.slice(1), setOf('-t', '-m')).positional
        if (name) env.remotes.add(name.text)
        asksRemote(url, `${how} ${r[0]}`, st, 'Points git at')
      }
      return
    case 'merge':
    case 'rebase':
    case 'cherry-pick':
    case 'revert': {
      const f = parseFlags(rest, MERGE_VALUE)
      const refs = [...f.positional]
      for (const onto of valuesOf(f, 'onto')) refs.push(textWord(onto))
      // Without a ref, merge and rebase use the upstream branch.
      if (!refs.length && (sub === 'merge' || sub === 'rebase')) bringsFiles(how, cwd, env, st)
      else takesRefs(refs, how, cwd, env, st)
      return
    }
    case 'checkout':
    case 'switch': {
      const f = parseFlags(
        rest,
        setOf('-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan', '--conflict'),
      )
      const dd = r.indexOf('--')
      const names = dd >= 0 ? f.positional.slice(0, -(r.length - dd - 1) || undefined) : f.positional
      const ref = names[0]
      if (!ref) return
      const paths = dd >= 0 ? rest.slice(dd + 1) : sub === 'checkout' ? names.slice(1) : []
      if (paths.length) takesFiles(ref, paths, how, cwd, env, st)
      // `git checkout src/a.ts` restores a file from the index.
      else if (
        dd < 0 &&
        sub === 'checkout' &&
        /\.[A-Za-z]\w*$/.test(ref.text) &&
        gitRefKind(ref, env) === 'local'
      )
        return
      else takesRefs([ref], how, cwd, env, st)
      return
    }
    case 'restore': {
      const f = parseFlags(rest, setOf('-s', '--source', '--pathspec-from-file'))
      const source = valuesOf(f, 's', 'source')[0]
      if (source) takesFiles(textWord(source), f.positional, how, cwd, env, st)
      return
    }
    case 'reset':
      if (r.some((x) => /^--(?:hard|merge|keep)$/.test(x)))
        takesRefs(parseFlags(rest).positional, how, cwd, env, st)
      return
    case 'read-tree':
      takesRefs(parseFlags(rest).positional, how, cwd, env, st)
      return
    case 'stash':
      if (/^(?:apply|pop|branch)$/.test(r[0] ?? '')) markCheckout(cwd, env, st)
      return
    case 'worktree': {
      if (r[0] !== 'add') return
      const [path, ref] = parseFlags(rest.slice(1), setOf('-b', '-B', '--reason')).positional
      if (path) checkWriteTarget(path, { ...env, cwd }, st)
      if (ref && gitRefKind(ref, env) === 'remote') add(st, `${UNREVIEWED} (git worktree add)`)
      return
    }
    case 'subtree':
      if (/^(?:add|pull|merge)$/.test(r.find((x) => !x.startsWith('-')) ?? '')) bringsFiles(how, cwd, env, st)
      return
    case 'submodule':
      if (r[0] === 'add' || (r[0] === 'update' && r.includes('--remote'))) {
        bringsFiles(`${how} ${r[0]}`, cwd, env, st)
      } else if (r[0] === 'update') markCheckout(cwd, env, st)
      return
    case 'clone': {
      const f = parseFlags(rest, CLONE_VALUE)
      const url = f.positional[0]
      asksRemote(url, how, st)
      const name = url && posix.basename(url.text.replace(/\/+$/, ''), '.git')
      const dest = f.positional[1] ?? (name ? textWord(name) : undefined)
      if (dest) checkWriteTarget(dest, { ...env, cwd }, st)
      if (f.long.has('template'))
        add(st, 'Uses a git template, which can install hooks (git clone --template)')
      for (const c of valuesOf(f, 'c', 'config')) {
        if (riskyGitOption(c, env, st)) add(st, 'Sets git options that can run other programs (git clone -c)')
      }
      return
    }
    case 'init':
      if (r.some((x) => /^--template(?:=|$)/.test(x)))
        add(st, 'Uses a git template, which can install hooks (git init --template)')
      return
    case 'apply': {
      if (r.some((x) => /^--(?:check|stat|numstat|summary)$/.test(x)) && !r.includes('--apply')) return
      const f = parseFlags(rest, setOf('-p', '-C', '--directory', '--exclude', '--include', '--whitespace'))
      applyPatch(how, f.positional, f.short.has('p') || f.long.has('directory'), { ...env, cwd }, st, io)
      return
    }
    case 'am': {
      const f = parseFlags(rest, setOf('-p', '-C', '--directory', '--exclude', '--include', '--whitespace'))
      applyPatch(how, f.positional, f.short.has('p') || f.long.has('directory'), { ...env, cwd }, st, io)
      return
    }
    default:
      return
  }
}

const MERGE_VALUE = wordSet(
  '-m -F -s --strategy -X --strategy-option --onto -x --exec --into-name --cleanup --file',
)

const CLONE_VALUE = wordSet(`
  -b --branch -o --origin -c --config --depth --reference --reference-if-able --separate-git-dir --filter
  -j --jobs --shallow-since --shallow-exclude -u --upload-pack --server-option
`)

/** An address given to git: https://.., ssh://.., git@host:path. A name such as origin, or a folder, is none. */
function asksRemote(remote: XWord | undefined, how: string, st: State, what?: string): void {
  const address = remote?.text ?? ''
  if (/^[\w-]+::/.test(address)) add(st, `Uses a git transport that can run a program (${how})`)
  else if (/^(?!file:)(?:[a-z][a-z0-9+.-]*:\/\/|[^/\s]+:)/i.test(address))
    reportRequest(address, how, st, what)
}

export function bringsFiles(how: string, cwd: string | null, env: Env, st: State): void {
  add(st, `${UNREVIEWED} (${how})`)
  markCheckout(cwd, env, st)
}

/**
 * Where the files of a git ref come from. 'remote': another machine (origin/x, FETCH_HEAD, an upstream, or a
 * ref only known at run time). 'own': HEAD and its ancestors. 'local': any other name or commit id, which is
 * usually a local branch.
 */
function gitRefKind(ref: XWord, env: Env): 'remote' | 'own' | 'local' {
  if (ref.dyn) return 'remote'
  const kinds = ref.text.split(/\.{2,3}/).map((x) => {
    const t = x.replace(/^[\^+]/, '')
    if (/^(?:FETCH_HEAD\b|(?:refs\/)?remotes\/|(?:origin|upstream)(?:\/|$))/.test(t)) return 'remote'
    if (/@\{(?:u|upstream|push)\}/i.test(t) || env.remotes.has(t.split('/')[0] ?? '')) return 'remote'
    return t === '' || /^(?:HEAD|ORIG_HEAD|@)(?:[~^@].*)?$/.test(t) ? 'own' : 'local'
  })
  return kinds.includes('remote') ? 'remote' : kinds.includes('local') ? 'local' : 'own'
}

/** Refs whose files land in the checkout: remote ones ask, other branches only mark the checkout as changed. */
function takesRefs(refs: XWord[], how: string, cwd: string | null, env: Env, st: State): void {
  const kinds = refs.map((r) => gitRefKind(r, env))
  if (kinds.includes('remote')) bringsFiles(how, cwd, env, st)
  else if (kinds.includes('local')) markCheckout(cwd, env, st)
}

/** Files taken from another commit are writes of those files (git checkout main -- CLAUDE.md). */
function takesFiles(ref: XWord, paths: XWord[], how: string, cwd: string | null, env: Env, st: State): void {
  if (gitRefKind(ref, env) === 'remote') add(st, `${UNREVIEWED} (${how})`)
  for (const p of paths) checkWriteTarget(p, { ...env, cwd }, st)
}
