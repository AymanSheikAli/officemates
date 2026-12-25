// Rules for programs that write to disks directly or format them. Programs that work on single files are in
// files.ts.

import { checkWriteTarget } from '../files/access'
import { add } from '../state'
import type { Call, RuleTable } from '../types'

export const DISK_RULES: RuleTable = [
  ['dd', ddRules],
  [
    'mkfs mke2fs newfs wipefs fdisk sfdisk gdisk parted',
    ({ name, st }) => add(st, `Formats or partitions a disk (${name})`),
  ],
  ['diskutil', diskutilRules],
]

function ddRules({ args, env, st }: Call): void {
  add(st, 'Writes raw data with dd')
  for (const w of args) {
    if (w.text.startsWith('of=')) checkWriteTarget({ ...w, text: w.text.slice(3) }, env, st)
  }
}

function diskutilRules({ a, st }: Call): void {
  if (/^(?:erase|partition|zero|random|secure|reformat|apfs|unmount|eject)/i.test(a[0] ?? '')) {
    add(st, `Changes disks or volumes (diskutil ${a[0]})`)
  }
}
