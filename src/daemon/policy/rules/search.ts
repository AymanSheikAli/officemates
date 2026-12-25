// Rules for find, fd and grep: searches through folders that hold secrets, and the commands find and fd run for every
// hit.

import { foundBy, type Items, withItems } from '../commands/input-items'
import { checkReadTarget, checkWriteTarget, noteRead } from '../files/access'
import { display, resolvePath } from '../files/paths'
import { globMatchesSecret, isSecretPath, searchesSecretStore } from '../files/secrets'
import { commandName, READERS } from '../programs/names'
import { findPlaces, grepOperands } from '../programs/search'
import { parseFlags, valuesOf } from '../shell/options'
import { textWord } from '../shell/words'
import { add, cloneEnv } from '../state'
import { snippet, wordSet } from '../text'
import type { Call, IO, RuleTable } from '../types'

export const SEARCH_RULES: RuleTable = [
  ['find gfind', findRules],
  ['fd fdfind', fdRules],
  ['grep egrep fgrep rg ag ack', grepRules],
]

function grepRules({ name, args, env, st }: Call): void {
  const { files, recursive } = grepOperands(name, args)
  if (recursive) {
    for (const t of files) {
      const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
      if (abs && searchesSecretStore(abs, st.ctx)) {
        add(st, `Searches all of ${display(abs, st.ctx)}, which holds secrets (${name})`)
      }
      if (abs) noteRead(abs, st)
    }
  }
}

function findRules({ args, env, st }: Call): void {
  const { roots, matches } = findPlaces(args)
  const storeRoot = roots.find((w) => {
    const abs = w.dyn ? null : resolvePath(w.text, env.cwd, st.ctx)
    if (abs) noteRead(abs, st)
    return abs !== null && searchesSecretStore(abs, st.ctx)
  })
  if (
    storeRoot &&
    args.some(
      (w, k) =>
        /^-(?:exec|execdir|ok|okdir)$/.test(w.text) && READERS.has(commandName(args[k + 1]?.text ?? '')),
    )
  ) {
    add(
      st,
      `Reads files across ${display(resolvePath(storeRoot.text, env.cwd, st.ctx) ?? storeRoot.text, st.ctx)}, which holds secrets (find)`,
    )
  }
  let items: Items | undefined
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (/^-i?name$/.test(a)) {
      const pat = args[i + 1]?.text ?? ''
      const hit = /[*?[]/.test(pat) ? globMatchesSecret(pat) : isSecretPath(`/x/${pat.toLowerCase()}`, false)
      if (hit) add(st, `Searches for secret files (find ${a} ${snippet(pat, 30)})`)
    }
    if (a === '-delete') add(st, 'Deletes files found by find (find -delete)')
    else if (/^-(?:exec|execdir|ok|okdir)$/.test(a)) {
      let j = i + 1
      while (j < args.length && args[j]?.text !== ';' && args[j]?.text !== '+') j++
      const sub = args.slice(i + 1, j)
      const subName = commandName(sub[0]?.text ?? '')
      if (/^(?:rm|unlink|shred|rmdir|srm)$/.test(subName))
        add(st, `Deletes files found by find (find ${a} ${subName})`)
      items ??= foundBy([...roots, ...matches], env, st)
      if (sub.length) {
        const io: IO = { piped: false, prev: [], fromXargs: false }
        st.walker.argv(withItems(sub, '{}', items), cloneEnv(env), st, io)
      }
      i = j
    } else if (/^-(?:fprint|fprint0|fprintf|fls)$/.test(a)) {
      const t = args[i + 1]
      if (t) checkWriteTarget(t, env, st)
      i++
    }
  }
}

const FD_VALUE = wordSet(`
  -d --max-depth --min-depth --exact-depth -E --exclude -t --type -e --extension -S --size -c --color -j
  --threads --base-directory --search-path --changed-within --changed-before -o --owner --max-results
  --path-separator --ignore-file --batch-size
`)

/** fd -x cmd / -X cmd: like find -exec, with the found names added when there is no placeholder. */
function fdRules({ name, args, env, st }: Call): void {
  const at = args.findIndex((w) => /^(?:-[a-zA-Z]*[xX]|--exec(?:-batch)?)$/.test(w.text))
  const f = parseFlags(at < 0 ? args : args.slice(0, at), FD_VALUE)
  const folders = valuesOf(f, 'search-path', 'base-directory')
  const roots = [...f.positional.slice(1), ...folders.map(textWord)]
  for (const w of roots) checkReadTarget(w, env, st)
  if (at < 0) return
  const end = args.findIndex((w, k) => k > at && w.text === ';')
  const sub = args.slice(at + 1, end < 0 ? args.length : end)
  if (!sub.length) return
  const braces = /\{(?:|\/|\/\/|\.|\/\.)\}/g
  const cmd = sub.map((w) => ({ ...w, text: w.text.replace(braces, '{}') }))
  if (!cmd.some((w) => w.text.includes('{}'))) cmd.push(textWord('{}'))
  if (/^(?:rm|unlink|shred|rmdir|srm)$/.test(commandName(sub[0]?.text ?? '')))
    add(st, `Deletes files found by ${name} (${name} ${args[at]?.text} ${sub[0]?.text})`)
  const items = foundBy(roots, env, st)
  st.walker.argv(withItems(cmd, '{}', items), cloneEnv(env), st, { piped: false, prev: [] })
}
