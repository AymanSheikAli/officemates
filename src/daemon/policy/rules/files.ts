// Rules for programs that delete, overwrite or edit files. Copies are in copies.ts, archives in archives.ts, and
// which places are protected is decided in files/access.ts.

import { checkDeletes, checkWriteTarget, isScratchFile } from '../files/access'
import { inProject, resolvePath } from '../files/paths'
import { noteWritten } from '../files/written'
import { fileArgs } from '../programs/file-args'
import { has, parseFlags, valuesOf } from '../shell/options'
import { textWord } from '../shell/words'
import { add } from '../state'
import { setOf } from '../text'
import type { Call, RuleTable } from '../types'

export const FILE_RULES: RuleTable = [
  ['rm srm', rmRules],
  ['unlink', unlinkRules],
  ['rmdir', rmdirRules],
  ['rimraf del-cli del trash trash-put rmtrash move-to-trash', trashRules],
  ['gio', gioRules],
  ['shred wipe', ({ name, st }) => add(st, `Overwrites files beyond recovery (${name})`)],
  ['tee', teeRules],
  ['sort', sortRules],
  ['uniq', uniqRules],
  ['split gsplit csplit', splitRules],
  ['truncate', truncateRules],
  ['yq', yqRules],
  ['sponge dos2unix unix2dos', spongeRules],
  ['sd', sdRules],
  ['xxd', xxdRules],
  ['base64 base32', base64Rules],
]

function rmRules({ args, env, st, io }: Call): void {
  const f = parseFlags(args)
  const rec = has(f, 'r', 'recursive') || f.short.has('R')
  const force = has(f, 'f', 'force')
  if (rec && force) add(st, 'Deletes files recursively and by force (rm -rf)')
  else if (rec) add(st, 'Deletes directories recursively (rm -r)')
  else if (force && !f.positional.every((t) => isScratchFile(t, env, st)))
    add(st, 'Force-deletes files (rm -f)')
  if (io.fromXargs) add(st, 'Deletes files listed by another command (xargs rm)')
  checkDeletes(f.positional, env, st, 'rm')
}

function unlinkRules({ name, args, env, st, io }: Call): void {
  if (io.fromXargs) add(st, `Deletes files listed by another command (xargs ${name})`)
  checkDeletes(parseFlags(args).positional, env, st, name)
}

/** rmdir takes only empty folders, so inside the project nothing is lost. */
function rmdirRules({ name, args, env, st }: Call): void {
  const outside = parseFlags(args).positional.filter((t) => {
    const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
    return !abs || !inProject(abs, st.ctx)
  })
  checkDeletes(outside, env, st, name)
}

function trashRules({ name, args, env, st, io }: Call): void {
  const files = parseFlags(args).positional
  if (name === 'rimraf' && files.length) add(st, 'Deletes files recursively and by force (rimraf)')
  if (io.fromXargs) add(st, `Deletes files listed by another command (xargs ${name})`)
  checkDeletes(files, env, st, name)
}

function gioRules({ args, a, env, st }: Call): void {
  if (a[0] === 'trash' || a[0] === 'remove')
    checkDeletes(parseFlags(args.slice(1)).positional, env, st, `gio ${a[0]}`)
}

function teeRules({ args, env, st, io }: Call): void {
  const f = parseFlags(args)
  for (const t of f.positional) {
    checkWriteTarget(t, env, st)
    const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
    if (abs && io.stdinText !== undefined && !io.piped)
      noteWritten(abs, `${io.stdinText}\n`, has(f, 'a', 'append'), env, st)
  }
}

function sortRules({ args, a, env, st }: Call): void {
  const f = parseFlags(args, setOf('-o', '--output', '-k', '--key', '-t', '--field-separator', '-S', '-T'))
  const outs = valuesOf(f, 'o', 'output')
  // --outp=x is --output=x
  for (const x of a) {
    const m = /^--(o[a-z]*)=(.+)$/.exec(x)
    if (m?.[1] && m[1] !== 'output' && 'output'.startsWith(m[1])) outs.push(m[2] ?? '')
  }
  for (const o of outs) checkWriteTarget(textWord(o), env, st)
}

function uniqRules({ args, env, st }: Call): void {
  const out = parseFlags(args, setOf('-f', '-s', '-w')).positional[1]
  if (out) checkWriteTarget(out, env, st)
}

function splitRules({ name, args, env, st }: Call): void {
  const f = parseFlags(args, setOf('-b', '-l', '-n', '-a', '-C', '-f', '--prefix', '--additional-suffix'))
  const prefixes = valuesOf(f, 'f', 'prefix')
  if (name !== 'csplit' && f.positional.length >= 2) {
    const p = f.positional[f.positional.length - 1]
    if (p) checkWriteTarget(p, env, st)
  }
  for (const p of prefixes) checkWriteTarget(textWord(p), env, st)
}

function truncateRules({ args, env, st }: Call): void {
  for (const t of parseFlags(args, setOf('-s', '-r', '--size', '--reference')).positional)
    checkWriteTarget(t, env, st)
}

function yqRules({ name, args, a, env, st }: Call): void {
  if (a.some((x) => /^-[a-zA-Z]*i|^--(?:inplace|in-place)/.test(x)))
    for (const t of fileArgs(name, args)) if (!t.text.startsWith('-')) checkWriteTarget(t, env, st)
}

function spongeRules({ args, env, st }: Call): void {
  for (const t of parseFlags(args, setOf('-c', '-p')).positional) checkWriteTarget(t, env, st)
}

function sdRules({ args, a, env, st }: Call): void {
  if (!a.some((x) => /^(?:-p|--preview)$/.test(x)))
    for (const t of parseFlags(args, setOf('-n', '--max-replacements', '-f', '--flags')).positional.slice(2))
      checkWriteTarget(t, env, st)
}

function xxdRules({ args, env, st }: Call): void {
  const out = parseFlags(args, setOf('-c', '-g', '-l', '-s', '-o', '-n', '-R')).positional[1]
  if (out) checkWriteTarget(out, env, st)
}

function base64Rules({ args, env, st }: Call): void {
  const f = parseFlags(args, setOf('-o', '--output', '-i', '--input', '-b', '-w'))
  for (const out of valuesOf(f, 'o', 'output')) if (out !== '-') checkWriteTarget(textWord(out), env, st)
}
