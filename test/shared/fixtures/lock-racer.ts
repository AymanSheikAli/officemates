import { join } from 'node:path'
import { tryAcquireLock } from '../../../src/shared/lock'

// One of several programs that go for the same locks at the same moments: <dir>/<round>.lock, one round every
// half millisecond from `startAt` on, by the clock that all programs of a computer share. It tells the test in
// which rounds it got the lock.

const [dir = '', rounds = '', startAt = ''] = process.argv.slice(2)
const won: number[] = []
for (let round = 0; round < Number(rounds); round++) {
  const at = BigInt(startAt) + BigInt(round) * 500_000n
  while (process.hrtime.bigint() < at) {}
  if (tryAcquireLock(join(dir, `${round}.lock`))) won.push(round)
}
process.send?.(won)
// It stays until the test lets it go: once it has ended, its locks are free for a slower one.
process.once('disconnect', () => process.exit())
