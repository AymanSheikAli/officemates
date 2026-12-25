// Rules for archives: tar, zip, 7z, cpio, gzip. What an archive holds is not known here, so unpacking one over the
// project folder asks.

import { posix } from 'node:path'
import { checkDeletes, checkWriteTarget } from '../files/access'
import { coversSession } from '../files/paths'
import { has, parseFlags } from '../shell/options'
import { textWord, words } from '../shell/words'
import { add } from '../state'
import { setOf, wordSet } from '../text'
import type { Call, Env, RuleTable, State, XWord } from '../types'

export const ARCHIVE_RULES: RuleTable = [
  ['tar gtar bsdtar', tarRules],
  ['zip', zipRules],
  ['gzip gunzip bzip2 bunzip2 xz unxz zstd', gzipRules],
  ['unzip', unzipRules],
  ['7z 7za 7zz unrar', sevenZipRules],
  ['cpio', cpioRules],
]

function gzipRules({ args, a, env, st }: Call): void {
  // They replace the file with a compressed or unpacked one, unless the result goes to standard output.
  if (!a.some((x) => /^-[a-zA-Z0-9]*[clt]|^--(?:stdout|to-stdout|list|test)$/.test(x)))
    for (const t of parseFlags(args, setOf('-o', '-S', '-T', '-D')).positional)
      checkWriteTarget(t, env, st, false)
}

function sevenZipRules({ name, args, a, env, st }: Call): void {
  if (a.includes('-sdel')) checkDeletes(parseFlags(args).positional.slice(2), env, st, name)
  if (a[0] === 'x' || a[0] === 'e') {
    const out = a.find((x) => /^-o./.test(x))?.slice(2)
    unpacksInto(name, out ?? '.', [], env, st)
  }
}

function cpioRules({ name, a, env, st }: Call): void {
  if (a.some((x) => x === '--extract' || /^-[a-zA-Z]*i/.test(x))) unpacksInto(name, '.', [], env, st)
}

function tarRules({ args, a, env, st }: Call): void {
  const first = a[0] ?? ''
  const cluster = first.startsWith('-') ? first.slice(1) : /^[a-zA-Z]+$/.test(first) ? first : ''
  const extract =
    cluster.includes('x') || a.some((x) => x === '--extract' || x === '--get' || /^-[a-zA-Z]*x/.test(x))
  const create = cluster.includes('c') || a.some((x) => x === '--create' || /^-[a-zA-Z]*c/.test(x))
  if (
    a.some(
      (x) =>
        // Long options may be shortened: --to-com runs a program too.
        /^--(?:to-c|checkpoint-a|use-c|info-|new-|rsh-|rmt-)/.test(x) || x === '-I',
    )
  ) {
    add(st, 'Uses a tar option that runs another program')
  }
  const dirIdx = a.findIndex((x) => x === '-C' || x === '--directory')
  const dir = dirIdx >= 0 ? a[dirIdx + 1] : a.find((x) => x.startsWith('--directory='))?.slice(12)
  if (extract) {
    const f = parseFlags(tarOptions(args), TAR_VALUE)
    if (f.short.has('P') || f.long.has('absolute-names'))
      add(st, 'Unpacks files to any path the archive names (tar -P)')
    // Options that rename members make their listed names useless.
    const renamed =
      [...f.long].some((x) => /^(?:strip|transform|xform|files-from)/.test(x)) || f.short.has('T')
    const toStdout = f.short.has('O') || f.long.has('to-stdout')
    const into = f.values.get('C')?.pop() ?? dir ?? '.'
    if (!toStdout) unpacksInto('tar', into, renamed ? [] : words(f.positional), env, st)
  }
  if (a.some((x) => /^--remove-f/.test(x)))
    checkDeletes(parseFlags(tarOptions(args), TAR_VALUE).positional, env, st, 'tar --remove-files')
  if (create) {
    let out: string | undefined
    const fIdx = a.findIndex(
      (x, k) => x === '-f' || x === '--file' || (k === 0 && /f$/.test(cluster) && x === first),
    )
    if (fIdx >= 0) out = a[fIdx + 1]
    else out = a.find((x) => x.startsWith('--file='))?.slice(7)
    if (out && out !== '-') checkWriteTarget(textWord(out), env, st)
  }
}

const TAR_VALUE = wordSet(`
  -f --file -C --directory -b -T --files-from -X --exclude-from --exclude --strip-components --transform
  --xform --format -H -s
`)

/** Old-style tar letters (`tar xzfC a.tgz dir`) as options with their values. */
function tarOptions(args: XWord[]): XWord[] {
  const first = args[0]
  if (!first || !/^[a-zA-Z]+$/.test(first.text)) return args
  const rest = args.slice(1)
  const out: XWord[] = []
  for (const c of first.text) {
    out.push(textWord(`-${c}`))
    if (/[fCbTX]/.test(c)) out.push(rest.shift() ?? textWord(''))
  }
  return [...out, ...rest]
}

function zipRules({ args, a, env, st }: Call): void {
  if (a.some((x) => /^(?:-TT|--unzip-command(?:=|$))/.test(x)))
    add(st, 'Uses a zip option that runs another program')
  const f = parseFlags(args, setOf('-b', '-t', '-n', '-P', '-O', '--out', '-s', '--temp-path', '--password'))
  const [archive, ...sources] = f.positional
  if (archive && archive.text !== '-') checkWriteTarget(archive, env, st)
  if (has(f, 'm', 'move')) checkDeletes(sources, env, st, 'zip -m')
}

function unzipRules({ args, a, env, st }: Call): void {
  if (a.some((x) => /^-(?!-)[a-zA-Z]*[lptvcZz]/.test(x)) && !a.includes('-d')) return
  const f = parseFlags(args, setOf('-d', '-P'))
  const excludes = f.short.has('x')
  const members = excludes ? [] : words(f.positional.slice(1))
  unpacksInto('unzip', f.values.get('d')?.[0] ?? '.', members, env, st)
}

/** Archives hold files nobody here has read. Named members are checked one by one. */
export function unpacksInto(how: string, dest: string, members: string[], env: Env, st: State): void {
  if (members.length) {
    for (const m of members) {
      const t = posix.join(dest, m)
      checkWriteTarget({ ...textWord(t), glob: /[*?[]/.test(m) }, env, st)
    }
    return
  }
  checkWriteTarget(textWord(dest), env, st)
  if (coversSession(dest, env, st)) {
    add(st, `Unpacks files nobody here has reviewed over the project folder (${how})`)
  }
}
