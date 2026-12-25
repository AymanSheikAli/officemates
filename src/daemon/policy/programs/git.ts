// Reads a git command line: the subcommand and global options, git config in both its forms, and which calls only
// read the repository. The rules for git are in rules/git.ts.

import { controlReason } from '../files/control-files'
import { inProject, resolvePath } from '../files/paths'
import { parseFlags, valuesOf } from '../shell/options'
import { words } from '../shell/words'
import { setOf, wordSet } from '../text'
import type { Env, State, XWord } from '../types'

interface GitCall {
  sub?: string
  rest: XWord[]
  /** key=value of each -c, and key=VARIABLE of each --config-env. */
  configs: string[]
  /** Folders given with -C, in order. */
  dirs: XWord[]
}

export function gitSubcommand(args: XWord[]): GitCall {
  const configs: string[] = []
  const dirs: XWord[] = []
  let i = 0
  for (; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix'].includes(a)) {
      i++
      if (a === '-C' && args[i]) dirs.push(args[i] as XWord)
      continue
    }
    if (a === '--config-env' || a.startsWith('--config-env=')) {
      configs.push(a.includes('=') ? a.slice(13) : (args[++i]?.text ?? ''))
      continue
    }
    if (a === '-c') {
      configs.push(args[++i]?.text ?? '')
      continue
    }
    if (a.startsWith('-c') && a.length > 2 && !a.startsWith('--')) {
      configs.push(a.slice(2))
      continue
    }
    if (a.startsWith('-')) continue
    break
  }
  return { sub: args[i]?.text, rest: args.slice(i + 1), configs, dirs }
}

/** `git grep -O<program>` opens the matches in any program. */
export const opensPager = (rest: XWord[]) => {
  const f = parseFlags(rest, setOf('-e', '-f', '-m', '-A', '-B', '-C'))
  return f.short.has('O') || [...f.long].some((x) => /^op/.test(x))
}

interface GitConfigCall {
  key?: XWord
  value?: XWord
  /** The call changes the configuration (set, unset, edit, remove or rename a section). */
  changes: boolean
  /** Configuration file named with --file. */
  file?: string
}

/** `git config`, both forms: `git config key value` and `git config set key value`. */
export function gitConfigCall(rest: XWord[]): GitConfigCall {
  const f = parseFlags(
    rest,
    setOf('-f', '--file', '--blob', '-t', '--type', '--default', '--comment', '--value', '--url'),
  )
  const file = valuesOf(f, 'file', 'f')[0]
  const verb = /^(?:get|list|set|unset|edit|rename-section|remove-section)$/.exec(
    f.positional[0]?.text ?? '',
  )?.[0]
  const [key, value] = verb ? f.positional.slice(1) : f.positional
  const call: GitConfigCall = { changes: false }
  if (file !== undefined) call.file = file
  const long = [...f.long]
  if (verb === 'get' || verb === 'list' || f.short.has('l') || long.some((x) => /^(?:get|list)/.test(x)))
    return call
  // Unambiguous starts of the long options work too (--unset-a).
  const writes = long.some((x) => /^(?:u|e|rem|ren|rep|ad)/.test(x)) || f.short.has('e')
  call.changes = verb !== undefined || writes || value !== undefined
  if (key && value) {
    call.key = key
    call.value = value
  }
  return call
}

const GIT_READ_SUBS = wordSet(`
  status log diff show blame annotate ls-files ls-tree rev-parse rev-list shortlog describe cat-file grep
  merge-base name-rev show-ref for-each-ref count-objects check-ignore check-attr whatchanged diff-tree
  diff-files diff-index version
`)

/** Options of `git config` that go with reading (a short form of --unset must not pass as one). */
const GIT_CONFIG_READ_FLAG =
  /^(?:-l|-z|-f|--(?:get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list|all|regexp|null|name-only|show-origin|show-scope|show-names|global|system|local|worktree|file|blob|type|bool|int|bool-or-int|path|default|includes|value|url|fixed-value)(?:=.*)?)$/

/** git subcommands and forms that only read the project's own repository. */
export function gitReadOnly(args: XWord[], env: Env, st: State): boolean {
  let cwd = env.cwd
  let i = 0
  for (; i < args.length; i++) {
    const x = args[i]?.text ?? ''
    if (
      /^(?:--no-pager|-P|--no-optional-locks|--no-replace-objects|--(?:literal|glob|noglob|icase)-pathspecs)$/.test(
        x,
      )
    )
      continue
    if (x === '-C') {
      const d = args[++i]
      cwd = d ? resolvePath(d.text, cwd, st.ctx) : null
      continue
    }
    if (x.startsWith('-')) return false // -c, --git-dir, --work-tree, --exec-path, -p, ...
    break
  }
  if (cwd === null || !inProject(cwd, st.ctx) || controlReason(cwd, st.ctx)) return false
  const sub = args[i]?.text ?? ''
  const r = words(args.slice(i + 1))
  if (r.some((x) => /^--output(?:-directory)?(?:=|$)|^--op|^-O/.test(x))) return false
  if (sub === 'grep' && opensPager(args.slice(i + 1))) return false
  if (r.includes('--ext-diff')) return false
  if (GIT_READ_SUBS.has(sub)) return true
  switch (sub) {
    case 'branch':
      return gitListOnly(r, false)
    case 'tag':
      return gitListOnly(r, true)
    case 'remote':
      return r.length === 0 || (r.length === 1 && /^(?:-v|--verbose)$/.test(r[0] ?? '')) || r[0] === 'get-url'
    case 'config': {
      const c = gitConfigCall(args.slice(i + 1))
      return !c.changes && r.every((x) => !x.startsWith('-') || GIT_CONFIG_READ_FLAG.test(x))
    }
    case 'stash':
      return r[0] === 'list' || r[0] === 'show'
    case 'worktree':
      return r[0] === 'list'
    case 'reflog':
      return !/^(?:expire|delete|drop|write)$/.test(r[0] ?? '')
    case 'submodule':
      return r.length === 0 || r[0] === 'status'
    default:
      return false
  }
}

/** `git branch` / `git tag` that only list: no names to create, no delete, move, copy or upstream options. */
function gitListOnly(r: string[], tag: boolean): boolean {
  let list = false
  let names = 0
  for (let k = 0; k < r.length; k++) {
    const x = r[k] ?? ''
    if (x === '-l' || x === '--list') list = true
    else if (/^--(?:contains|no-contains|merged|no-merged|points-at)$/.test(x)) {
      list = true
      k++
    } else if (/^--(?:contains|no-contains|merged|no-merged|points-at)=/.test(x)) list = true
    else if (/^--(?:sort|format)$/.test(x)) k++
    else if (
      /^-(?:a|r|v|vv|i)$|^-n\d*$|^--(?:all|remotes|verbose|show-current|ignore-case|no-color|color|column|no-column|omit-empty|sort=.*|format=.*|color=.*|column=.*|abbrev=.*)$/.test(
        x,
      )
    ) {
      if (tag && /^-n/.test(x)) list = true
    } else if (x.startsWith('-')) return false
    else names++
  }
  return names === 0 || list
}
