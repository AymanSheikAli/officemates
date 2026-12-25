// xargs and parallel: they run a command once for each item of their input. This finds that command and fills the
// items in as far as they are known; input-items.ts says what is known about them.

import { firstPositional, parseFlags, valuesOf } from '../shell/options'
import { joinArgs } from '../shell/words'
import { add } from '../state'
import { wordSet } from '../text'
import type { IO, Unwrapped, WrapperCall } from '../types'
import { type Items, inputItems, withItems } from './input-items'

const XARGS_VALUE = wordSet(`
  -I -J -L -n -P -R -S -s -d -E -a --arg-file --delimiter --max-args --max-procs --max-chars
`)
const PARALLEL_VALUE = wordSet(`
  -j --jobs -S --sshlogin --sshloginfile -a --arg-file --colsep -d --delimiter -I --replace --joblog
  --results --tmpdir --workdir --timeout -n --max-args -N --max-replace-args -L --max-lines --halt
`)

export function xargs({ args, env, st, io }: WrapperCall): Unwrapped | null {
  const i = firstPositional(args, XARGS_VALUE)
  if (i >= args.length) return null
  const f = parseFlags(args.slice(0, i), XARGS_VALUE)
  const placeholder =
    valuesOf(f, 'I', 'J', 'replace')[0] ?? (f.short.has('i') || f.long.has('replace') ? '{}' : undefined)
  const perItem: IO = { ...io, fromXargs: true, perItem: placeholder ? { placeholder } : {} }
  const fromFile = f.values.has('a') || f.values.has('arg-file')
  const items = fromFile ? { names: false } : inputItems(io, env, st)
  return { argv: withItems(args.slice(i), placeholder, items), io: perItem }
}

/** parallel [options] command args ::: values | :::: files */
export function parallel({ args, env, st, io }: WrapperCall): Unwrapped | null {
  const i = firstPositional(args, PARALLEL_VALUE)
  const end = args.findIndex((a, k) => k >= i && /^:{3,4}\+?$/.test(a.text))
  const cmd = args.slice(i, end < 0 ? args.length : end)
  const values = end >= 0 && /^:::\+?$/.test(args[end]?.text ?? '') ? args.slice(end + 1) : undefined
  const code = cmd.map((w) => w.text).join(' ')
  if (/^(?:\{\})?$/.test(code.trim())) {
    // Without a command every value or input line is a command itself.
    if (values) for (const v of values) st.walker.shellText(v, env, st, 'parallel')
    else add(st, 'Runs every line of its input as a command (parallel)')
    return null
  }
  const items: Items = values
    ? { known: values.map((v) => v.text).join('\n'), names: false }
    : end >= 0
      ? { names: false }
      : inputItems(io, env, st)
  const placeholder = cmd.some((w) => w.text.includes('{}')) ? '{}' : undefined
  // The words are joined and run by a shell, so `parallel 'a; b {}'` holds two commands.
  if (cmd.some((w) => /[\s;&|<>$`()]/.test(w.text))) {
    st.walker.shellText({ ...joinArgs(cmd), text: code }, env, st, 'parallel')
  }
  return {
    argv: withItems(cmd, placeholder, items),
    io: { ...io, fromXargs: true, perItem: { placeholder: '{}' } },
  }
}
