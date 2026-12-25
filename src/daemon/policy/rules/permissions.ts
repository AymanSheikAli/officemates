// Rules for chmod, chown and chgrp: recursive changes, files everyone can write, setuid bits, places outside the
// project, and git hooks that become runnable.

import { checkPermTarget } from '../files/access'
import { isGitHook } from '../files/control-files'
import { display, resolvePath } from '../files/paths'
import { has, parseFlags } from '../shell/options'
import { add } from '../state'
import type { Call, RuleTable } from '../types'

export const PERMISSION_RULES: RuleTable = [
  ['chmod', chmodRules],
  ['chown chgrp', chownRules],
]

function chownRules({ name, args, env, st }: Call): void {
  const f = parseFlags(args)
  if (has(f, 'R', 'recursive')) add(st, `Changes ownership recursively (${name} -R)`)
  for (const t of f.positional.slice(1)) checkPermTarget(t, env, st, name)
}

function chmodRules({ args, env, st }: Call): void {
  const f = parseFlags(args.filter((w) => !/^[-+][rwxXst]+$/.test(w.text) || w.text.startsWith('--')))
  if (has(f, 'R', 'recursive')) add(st, 'Changes permissions recursively (chmod -R)')
  const modeWord = args.find((w) => !w.text.startsWith('-') || /^-[rwxXst]+$/.test(w.text))
  const mode = modeWord?.text ?? ''
  if (/^[0-7]{3,4}$/.test(mode)) {
    const d = mode.padStart(4, '0')
    if (Number(d[3]) & 2) add(st, `Makes files writable by everyone (chmod ${mode})`)
    if (Number(d[0]) & 6) add(st, `Sets setuid or setgid bits (chmod ${mode})`)
  } else if (mode) {
    for (const clause of mode.split(',')) {
      const m = /^([ugoa]*)([-+=])([rwxXst]*)$/.exec(clause)
      if (!m) continue
      const who = m[1] ?? ''
      const perms = m[3] ?? ''
      if (m[2] !== '-' && perms.includes('w') && (who.includes('o') || who.includes('a'))) {
        add(st, `Makes files writable by everyone (chmod ${mode})`)
      }
      if (m[2] !== '-' && perms.includes('s')) add(st, `Sets setuid or setgid bits (chmod ${mode})`)
    }
  }
  const targets = modeWord ? f.positional.filter((w) => w !== modeWord) : f.positional
  const runnable = /^[0-7]+$/.test(mode) ? /[1357]/.test(mode.slice(-3)) : /[+=][rwst]*[xX]/.test(mode)
  for (const t of targets) {
    checkPermTarget(t, env, st, 'chmod')
    const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
    if (abs && runnable && isGitHook(abs)) {
      add(st, `Lets git run the hook ${display(abs, st.ctx)} (chmod ${mode})`)
    }
  }
}
