// Rules for patch, and for git apply and am: a patch with known text is checked file by file, any other asks. The
// changes inside a patch are not judged.

import { checkWriteTarget } from '../files/access'
import { resolvePath } from '../files/paths'
import { markCheckout, writtenContent } from '../files/written'
import { patchTargets } from '../programs/patch-files'
import { parseFlags, valuesOf } from '../shell/options'
import { textWord } from '../shell/words'
import { add } from '../state'
import { setOf } from '../text'
import type { Call, Env, IO, RuleTable, State, XWord } from '../types'

export const PATCH_RULES: RuleTable = [['patch gpatch', patchRules]]

function patchRules({ args, env, st, io }: Call): void {
  if (args.some((w) => /^--(?:dry-run|version|help)$/.test(w.text))) return
  const f = parseFlags(
    args,
    setOf(
      '-p',
      '-i',
      '--input',
      '-d',
      '--directory',
      '-o',
      '--output',
      '-r',
      '--reject-file',
      '-F',
      '-B',
      '-V',
      '-z',
      '-D',
    ),
  )
  const input = valuesOf(f, 'i', 'input')
  const files = input.length ? input.map(textWord) : f.positional.slice(1, 2)
  // Without -p1 patch strips folders by its own rules, so the names in the patch are not the files it changes.
  const strip = valuesOf(f, 'p', 'strip')[0]
  const remapped = strip !== '1' || f.short.has('d') || f.long.has('directory')
  if (f.positional[0]) {
    // patch file.c fix.diff changes just that file
    checkWriteTarget(f.positional[0], env, st)
    return
  }
  applyPatch('patch', files, remapped, env, st, io)
}

/**
 * A patch whose text is known (written in this conversation or typed on standard input) is checked file by
 * file, like Edit calls. Any other patch can change anything, the gate's own settings included.
 */
export function applyPatch(
  how: string,
  files: XWord[],
  remapped: boolean,
  env: Env,
  st: State,
  io: IO,
): void {
  const texts = files.map((w) => patchText(w.dyn ? null : resolvePath(w.text, env.cwd, st.ctx), env, st))
  if (!files.length)
    texts.push(io.piped ? undefined : (io.stdinText ?? patchText(io.stdinFile ?? null, env, st)))
  const targets = texts.map((t) => (t === undefined || remapped ? null : patchTargets(t)))
  if (targets.includes(null)) {
    add(st, `Applies a patch whose changes cannot be checked here (${how})`)
    markCheckout(env.cwd, env, st)
  }
  for (const t of targets.flatMap((x) => x ?? [])) checkWriteTarget(textWord(t), env, st)
}

function patchText(abs: string | null, env: Env, st: State): string | undefined {
  return (abs && !env.fetched.has(abs) ? writtenContent(abs, env, st) : undefined) ?? undefined
}
