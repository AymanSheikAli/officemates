// Which arguments of a command can name files. Patterns, filters, messages and branch names are left out, so that a
// search for the word "credentials" does not look like reading a file of that name.

import { posix } from 'node:path'
import { parseFlags, valuesOf } from '../shell/options'
import { textWord } from '../shell/words'
import { setOf, wordSet } from '../text'
import type { XWord } from '../types'
import { gitSubcommand } from './git'
import { awkInvocation } from './interpreters'
import { grepOperands, jqOperands } from './search'

/** Options of git log, diff and similar whose value is a search text, a person or a date. */
const GIT_SEARCH_OPTION = /^(?:-[SG]|--(?:grep|author|committer|since|until|after|before))$/
/** git subcommands whose plain words are branches, tags, remotes or settings. */
const GIT_NAMES_ONLY = wordSet(`
  branch switch tag merge rebase push fetch pull cherry-pick revert remote describe commit stash config
  merge-base name-rev for-each-ref show-ref ls-remote bisect notes
`)

function gitFileArgs(args: XWord[]): XWord[] {
  const { sub = '', rest } = gitSubcommand(args)
  const head = args.slice(0, Math.max(0, args.length - rest.length - 1))
  if (sub === 'grep') return [...head, ...grepOperands('grep', rest).files]
  const out: XWord[] = []
  const dashes = rest.findIndex((w) => w.text === '--')
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i] as XWord
    const option = dashes < 0 || i < dashes
    if (option && (sub === 'checkout' ? /^(?:-[bB]|--orphan)$/ : GIT_SEARCH_OPTION).test(w.text)) i++
    else if (option && /^(?:-[SG].|--(?:grep|author|committer|format|pretty)=)/.test(w.text)) continue
    else if (option && GIT_NAMES_ONLY.has(sub) && !/^(?:-F|-f|--file)$/.test(rest[i - 1]?.text ?? ''))
      continue
    // `git checkout fix/secrets` is a branch; a file to restore has an extension or a leading dot.
    else if (option && sub === 'checkout' && !posix.basename(w.text).includes('.')) continue
    else {
      out.push(w)
      // HEAD~1:.env, origin/main:.env, stash@{0}:.env
      const path = /^[^:]+:(?!\/\/)(.+)$/.exec(w.text)?.[1]
      if (path && !w.text.startsWith('-')) out.push({ ...w, text: path })
    }
  }
  return [...head, ...out]
}

/** The arguments that can name files: search patterns, filters, scripts, messages and branch names are not. */
export function fileArgs(name: string, args: XWord[]): XWord[] {
  switch (name) {
    case 'grep':
    case 'egrep':
    case 'fgrep':
    case 'zgrep':
    case 'rg':
    case 'ag':
    case 'ack':
      return grepOperands(name, args).files
    case 'git':
      return gitFileArgs(args)
    case 'jq':
    case 'gojq':
    case 'jaq':
      return jqOperands(args).files
    case 'yq': {
      // `yq .env` reads the file .env, so a word is an expression only when a file follows it.
      const words = args.filter((w) => !/^(?:e|ea|eval|eval-all)$/.test(w.text))
      const pos = words.filter((w) => !w.text.startsWith('-'))
      return pos.length > 1 ? words.filter((w) => w !== pos[0]) : words
    }
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk': {
      const { files, data } = awkInvocation(args)
      return [...files.map(textWord), ...data]
    }
    case 'sed':
    case 'gsed': {
      const f = parseFlags(args, setOf('-e', '-f', '--expression', '--file', '--line-length'))
      const scripts = f.values.has('e') || f.values.has('f') || f.long.has('expression') || f.long.has('file')
      const files = valuesOf(f, 'f', 'file')
      const first = f.short.has('l') && /^\d+$/.test(f.positional[0]?.text ?? '') ? 2 : 1
      return [...files.map(textWord), ...f.positional.slice(scripts ? 0 : first)]
    }
    case 'python':
    case 'node':
    case 'perl':
    case 'ruby':
      // Inline code is not a path; codePathChecks reads the strings in it.
      return args.filter((_, i) => !/^-(?:[a-zA-Z]*[ceE]|p|-eval|-print)$/.test(args[i - 1]?.text ?? ''))
    case 'find':
    case 'gfind':
      // Without -exec only names are printed, whatever the patterns match.
      if (args.some((w) => /^-(?:exec|ok)/.test(w.text))) return args
      return args.filter((_, i) => !/^-i?(?:path|wholename|regex|lname)$/.test(args[i - 1]?.text ?? ''))
    default:
      return args
  }
}

/** Paths an argument may name: the word itself, --opt=PATH, @PATH (curl), if=/of= (dd), REF:PATH. */
export function pathCandidates(t: string): string[] {
  if (!t || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    const m = /^file:\/\/(\/.*)$/i.exec(t)
    return m?.[1] ? [m[1]] : []
  }
  const out = [t]
  const eq = t.indexOf('=')
  if (t.startsWith('-') && eq > 0) out.push(t.slice(eq + 1))
  if (/^(?:if|of)=/.test(t)) out.push(t.slice(3))
  if (t.startsWith('@')) out.push(t.slice(1))
  const at = t.search(/=[@<]/)
  if (at >= 0) out.push(t.slice(at + 2).replace(/;.*$/, ''))
  const colon = /^[^/:=@]+:(.+)$/.exec(t)
  if (colon?.[1]) out.push(colon[1])
  return out.filter((x) => x.length > 0)
}

/** Files given to an option that loads a program or settings: `make -f rules.txt`, `--config x.txt`. */
export function programFiles(argv: XWord[]): string[] {
  return argv.flatMap((w, i) => {
    if (/^(?:-[fcrE]|--(?:\w+-?)*(?:file|config|require|import|loader|script|exec))$/.test(w.text))
      return [argv[i + 1]?.text ?? '']
    const m = /^(?:-[fr]|--(?:\w+-?)*(?:file|config|require|import|loader|script|exec)=)(.+)$/.exec(w.text)
    return m?.[1] ? [m[1]] : []
  })
}
