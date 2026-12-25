// The words that xargs, parallel, find -exec and fd -x add to a command. They are filled in where the command shows
// them; otherwise the command is reviewed as one that gets file names or unknown text.

import { outsideRoot } from '../files/access'
import { fileArgs } from '../programs/file-args'
import { gitSubcommand } from '../programs/git'
import { commandName, READERS, SHELLS } from '../programs/names'
import { findPlaces } from '../programs/search'
import { knownOutput } from '../shell/printed-text'
import { blankWord, textWord, words } from '../shell/words'
import { wordSet } from '../text'
import type { CmdInfo, Env, IO, State, XWord } from '../types'

/** The words xargs, parallel and find -exec add to a command. */
export interface Items {
  /** The words themselves, when they are plain text of the command (echo a b | xargs ..). */
  known?: string
  /** File names printed by ls, find, git ls-files and similar, and not arbitrary text. */
  names: boolean
  /** A place outside the project, or with agent settings, where the names come from. */
  root?: string
}

/** The files a search below these folders finds. */
export function foundBy(roots: XWord[], env: Env, st: State): Items {
  const root = outsideRoot(roots, env, st)
  return root ? { names: true, root } : { names: true }
}

/** Filters that pass some of their input lines on unchanged. */
const LINE_FILTERS = wordSet('grep egrep fgrep head tail sort uniq')

/** Commands that print file names or numbers. */
function printsNames(info: CmdInfo): boolean {
  const a = words(info.args)
  switch (info.name) {
    case 'ls':
    case 'seq':
      return true
    case 'fd':
    case 'fdfind':
      return !a.some((x) => /^(?:-[a-zA-Z]*[xX]|--exec(?:-batch)?)$/.test(x))
    case 'find':
    case 'gfind':
      return !a.some((x) => /^-(?:exec|execdir|ok|okdir|printf)$/.test(x))
    case 'grep':
    case 'egrep':
    case 'fgrep':
    case 'rg':
      return a.some((x) => /^-[a-zA-Z]*[lL]$|^--files/.test(x))
    case 'git':
      return (
        gitSubcommand(info.args).sub === 'ls-files' ||
        a.some((x) => x === '--name-only' || x === '-l' || x === '--files-with-matches')
      )
    default:
      return false
  }
}

export function inputItems(io: IO, env: Env, st: State): Items {
  if (!io.piped) return io.stdinText === undefined ? { names: false } : { known: io.stdinText, names: false }
  let k = io.prev.length - 1
  const filters = (info: CmdInfo | null | undefined) =>
    !!info &&
    LINE_FILTERS.has(info.name) &&
    !fileArgs(info.name, info.args).some((w) => !w.text.startsWith('-'))
  while (k > 0 && filters(io.prev[k])) k--
  const from = io.prev[k]
  if (!from) return { names: false }
  const known = k === io.prev.length - 1 ? knownOutput(from, { piped: k > 0, prev: [] }) : undefined
  if (known !== undefined) return { known, names: false }
  if (!printsNames(from)) return { names: false }
  const { roots, matches } = findPlaces(from.args)
  const paths = /^g?find$/.test(from.name) ? [...roots, ...matches] : fileArgs(from.name, from.args)
  const root = outsideRoot(
    paths.filter((w) => !w.text.startsWith('-')),
    env,
    st,
  )
  return root ? { names: true, root } : { names: true }
}

/** Programs that change the files they are given. */
const CHANGES_FILES = wordSet(`
  truncate tee sed gsed mv cp install ln chmod chown chgrp rm unlink rmdir gzip gunzip xz unxz bzip2 bunzip2 zstd
  perl ex ed vim sponge yq sd dos2unix unix2dos rimraf trash trash-put shred
`)
const RUNS_CODE_ARG = wordSet('eval awk gawk mawk nawk python perl ruby php node deno bun lua osascript')

/** The command as it runs for one item, with the item filled in as far as it is known. */
export function withItems(argv: XWord[], placeholder: string | undefined, items: Items): XWord[] {
  // Long input for a long command is treated as unknown: filling it in would take too long.
  const known = (items.known?.length ?? 0) * argv.length > 1_000_000 ? undefined : items.known?.trim()
  const name = commandName(argv[0]?.text ?? '')
  const runsCode = argv.some((w) => {
    const n = commandName(w.text)
    return SHELLS.has(n) || RUNS_CODE_ARG.has(n)
  })
  if (placeholder && argv.some((w) => w.text.includes(placeholder))) {
    return argv.map((w, i) => {
      if (!w.text.includes(placeholder)) return w
      const text = w.text.replaceAll(placeholder, known ?? items.root ?? placeholder)
      // A file name is harmless as an argument, but not as the command itself.
      const before = w.text.slice(0, w.text.indexOf(placeholder))
      const isCommand = i === 0 || (runsCode && /(?:^|[;&|(\n`{])\s*$/.test(before))
      return { ...w, text, dyn: w.dyn || (known === undefined && (!items.names || isCommand)) }
    })
  }
  if (placeholder) return argv
  if (known !== undefined) {
    const extra = known.split(/\s+/).filter(Boolean).slice(0, 64)
    return [...argv, ...extra.map(textWord)]
  }
  const item: XWord = { ...blankWord('{}'), text: items.root ?? '{}' }
  if (argv.some((w) => SHELLS.has(commandName(w.text))) && argv.some((w) => /^-[a-z]*c$/.test(w.text)))
    return [...argv, items.names ? { ...item, param: true } : { ...item, dyn: true }]
  if (items.root && (CHANGES_FILES.has(name) || (READERS.has(name) && !RUNS_CODE_ARG.has(name))))
    return [...argv, item]
  return !items.names && CHANGES_FILES.has(name) ? [...argv, { ...item, dyn: true }] : argv
}
