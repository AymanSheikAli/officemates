// The three levels, and what a computer allows, in words. The names are the same as in the command line and
// the guide.

import type { Level, LocalPolicy } from '../../../src/shared/protocol'

export const LEVELS: readonly { value: Level; label: string; help: string }[] = [
  {
    value: 'observe',
    label: 'Observe',
    help: 'It answers questions. Everything that changes something asks first.',
  },
  { value: 'collaborate', label: 'Collaborate', help: 'It does what others ask. Risky steps ask first.' },
  { value: 'trusted', label: 'Trusted', help: 'It does what others ask and never asks first.' },
]

export const levelName = (level: string): string => LEVELS.find((l) => l.value === level)?.label ?? level

/** What a computer lets messages from the office do, in the words of `officemates allow`. */
export function allows(p: LocalPolicy): string {
  if (p.maxLevel === 'observe' && p.operatorTrust === 'peer' && p.remoteApprovals === 'off')
    return 'It answers. Every change asks on that computer first.'
  if (p.maxLevel === 'collaborate' && p.operatorTrust === 'user' && p.remoteApprovals === 'on')
    return 'It takes work from you here. When it asks for permission, you can answer here.'
  const parts = [
    p.operatorTrust === 'user'
      ? 'What you write counts as typed there'
      : 'What you write counts as a request from an agent',
    p.remoteApprovals === 'on'
      ? 'you can answer its questions here'
      : 'its questions are answered over there',
  ]
  return `${parts.join(', ')}. Highest level: ${levelName(p.maxLevel)}.`
}
