// Rules for commands that print secrets: the environment, shell history, keychains and password managers. Secret files
// are found by commands/generic-checks.ts, whatever program reads them.

import { add } from '../state'
import type { Call, RuleTable } from '../types'

export const SECRET_RULES: RuleTable = [
  ['history', ({ st }) => add(st, 'Reads shell history, which can contain secrets')],
  ['printenv', ({ st }) => add(st, 'Prints environment variables, which can contain secrets')],
  ['ps', psRules],
  ['security', keychainRules],
  ['gpg gpg2', gpgRules],
  ['pass gopass', passRules],
  [
    'op bw lpass vault sops doppler infisical chamber aws-vault secret-tool keyring ansible-vault',
    ({ name, st }) => add(st, `Reads or changes stored secrets (${name})`),
  ],
]

function psRules({ a, st }: Call): void {
  // BSD-style `ps e` / `ps eww` and macOS `ps -E` print each process's environment; Linux `ps -e` does not.
  if (
    a.some(
      (x, i) =>
        // Values such as `-o etime` and `-u someone` are not options.
        (/^[a-zA-Z]+$/.test(x) && x.includes('e') && !/^-[a-zA-Z]*[oOpuUtgGCsNkqD]$/.test(a[i - 1] ?? '')) ||
        /^-[a-zA-Z]*E/.test(x),
    )
  )
    add(st, 'Prints the environment of running processes, which can contain secrets (ps)')
}

function keychainRules({ a, st }: Call): void {
  if (/^(?:find-(?:generic|internet)-password|dump-keychain|export|unlock-keychain)$/.test(a[0] ?? '')) {
    add(st, `Reads keychain secrets (security ${a[0]})`)
  }
}

function gpgRules({ a, st }: Call): void {
  if (a.some((x) => /^(?:-d|--decrypt|--export-secret-keys|--export-secret-subkeys)$/.test(x))) {
    add(st, 'Decrypts data or exports private keys (gpg)')
  }
}

function passRules({ name, a, st }: Call): void {
  if (!a[0] || /^(?:show|ls|list|find|grep|-c|--clip)$/.test(a[0]) || !a[0].startsWith('-')) {
    add(st, `Reads the password store (${name})`)
  }
}
