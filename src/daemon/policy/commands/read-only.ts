// Decides whether a command provably only reads, so that the level observe does not ask for it. It fails closed:
// a program or option that is not listed here is not a plain read, which does not make it risky.

import { controlReason } from '../files/control-files'
import { inProject, resolvePath } from '../files/paths'
import { gitReadOnly } from '../programs/git'
import { DASH_V_VERSION, READ_ONLY_CMDS } from '../programs/names'
import { abbreviates, parseFlags, valuesOf } from '../shell/options'
import { words } from '../shell/words'
import { setOf, wordSet } from '../text'
import type { Env, State, XWord } from '../types'

/** True when the command provably only reads. Called before the per-command rules run. */
export function readOnlyArgv(name: string, first: XWord, args: XWord[], env: Env, st: State): boolean {
  if (first.text.includes('/') || first.sub || first.glob) return false
  if (args.some((a) => a.dyn || a.sub || a.proc)) return false
  const a = words(args)
  // pytest imports the project's conftest.py even to print its help.
  if (
    a.length === 1 &&
    name !== 'pytest' &&
    (/^(?:--version|--help|-V)$/.test(a[0] ?? '') || (a[0] === '-v' && DASH_V_VERSION.has(name)))
  )
    return true
  if (!READ_ONLY_CMDS.has(name)) return false
  switch (name) {
    case 'printf':
      return !a.includes('-v') // printf -v 'a[$(cmd)]' runs the subscript
    case 'test':
    case '[':
      return !a.some((x) => x === '-v' || x === '-R')
    case 'date':
      return dateReadOnly(a)
    case 'hostname':
      return a.every((x) =>
        /^-[sfiIdaA]$|^--(?:short|fqdn|long|ip-address|all-ip-addresses|domain|alias)$/.test(x),
      )
    case 'sort': {
      const f = parseFlags(args, setOf('-k', '-t', '-S', '-T', '-o'))
      return !f.short.has('o') && !abbreviates(f, 'output') && !abbreviates(f, 'compress-program')
    }
    case 'uniq':
      return parseFlags(args, setOf('-f', '-s', '-w')).positional.length <= 1
    case 'tree':
      return !a.some((x) => /^-[a-zA-Z]*[oR]/.test(x) || /^--output(?:=|$)/.test(x))
    case 'file':
      return !a.some((x) => /^-[a-zA-Z]*C/.test(x) || x.startsWith('--co'))
    case 'find':
      return !a.some((x) => /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(x))
    case 'rg':
      return !a.some((x) => /^--(?:pre|pre-glob|hostname-bin)(?:=|$)/.test(x))
    case 'sed':
      return sedReadOnly(args)
    case 'git':
      return gitReadOnly(args, env, st)
    case 'cd': {
      const pos = parseFlags(args).positional
      const t = pos[0]
      if (pos.length !== 1 || !t || t.text === '-') return false
      const abs = resolvePath(t.text, env.cwd, st.ctx)
      return abs !== null && inProject(abs, st.ctx) && !controlReason(abs, st.ctx)
    }
    default:
      return true
  }
}

/** `date` that prints: no -s, no unknown long option, and no bare argument (`date 0101` sets the clock). */
function dateReadOnly(a: string[]): boolean {
  const neverSets = a.includes('-j') // macOS: parse and print only
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? ''
    if (/^-[dfr]$|^--(?:date|file|reference)$/.test(x)) i++
    else if (
      /^(?:\+|-v|-[ujnR]*(?:$|I))/.test(x) ||
      /^--(?:utc|universal|iso-8601|rfc-|date=|file=|reference=)/.test(x)
    )
      continue
    else if (!neverSets || x.startsWith('-')) return false
  }
  return true
}

const SED_LONG = wordSet(
  'expression quiet silent regexp-extended null-data separate unbuffered line-length posix debug',
)
const SED_ADDR = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\.)*/)`
/** Line or pattern ranges that print, delete from the output or quit: `1,20p`, `/x/p`, `$=`. */
const SED_PRINT = new RegExp(
  String.raw`^(?:${SED_ADDR}(?:\s*,\s*(?:${SED_ADDR}|\+\d+))?)?\s*(?:!\s*)?[pdq=lQ]$`,
)
/** One substitution without the w (write a file) or e (run a command) flags. */
const SED_SUBST = /^s([/|#:,])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpiI0-9]*$/

/** sed without -i, without a script file, and only with print-style commands or plain substitutions. */
function sedReadOnly(args: XWord[]): boolean {
  // -l takes a number in GNU sed and nothing on macOS, where `-li.bak` edits in place.
  const f = parseFlags(args, setOf('-e', '-f', '--expression', '--file', '--line-length'))
  // -i edits in place (-I on macOS), -f runs a script file; long options may be abbreviated.
  if (f.short.has('i') || f.short.has('I') || f.short.has('f')) return false
  if ([...f.long].some((x) => !SED_LONG.has(x))) return false
  const scripts = valuesOf(f, 'e', 'expression')
  if (!scripts.length) {
    const s = f.positional[0]
    if (!s) return false
    scripts.push(s.text)
  }
  return scripts.every((s) => {
    const cmds = s
      .split(/;|\n/)
      .map((x) => x.trim())
      .filter(Boolean)
    return cmds.length > 0 && cmds.every((c) => SED_PRINT.test(c) || SED_SUBST.test(c))
  })
}
