import { join } from 'node:path'
import { acquireLock, lockOwner, tryAcquireLock } from '../shared/lock'
import { homePaths } from '../shared/paths'
import { waitFor } from './background'
import { CliError, out, style } from './ui'

// `up`, `join`, `setup` and `uninstall` look at what is there, decide, and then write several files that
// belong together. Two of them at once would each take the half-done work of the other for the user's own,
// so they take turns.

/** Longer than a first run takes: the office, the daemon and `claude mcp add` each get their time. */
const WAIT_MS = 120_000
/** Only matters when the pid of a command that died belongs to another program by now. */
const STALE_MS = 10 * 60_000

const lockPath = (home: string): string => join(homePaths(home).runDir, 'setup.lock')

function sayWaiting(): void {
  out(style.dim('Another officemates command is setting up this computer. Waiting for it to finish.'))
}

function stillBusy(home: string): CliError {
  const pid = lockOwner(lockPath(home), STALE_MS)?.pid
  return new CliError(
    `another officemates command${pid ? ` (pid ${pid})` : ''} is still setting up this computer`,
    1,
    'Wait until it is done, then run the same command again.',
  )
}

/** Runs `work` while no other command changes the setup. Look at the current state inside of it. */
export async function withSetupLock<T>(home: string, work: () => Promise<T>): Promise<T> {
  const path = lockPath(home)
  let lock = tryAcquireLock(path, STALE_MS)
  if (!lock) {
    sayWaiting()
    lock = await acquireLock(path, { timeoutMs: WAIT_MS, staleMs: STALE_MS })
  }
  if (!lock) throw stillBusy(home)
  try {
    return await work()
  } finally {
    lock.release()
  }
}

/**
 * Lets a command that is changing the setup finish, without taking the lock: whoever only looks around, to
 * ask a question first, leaves no trace on this computer.
 */
export async function otherSetupDone(home: string): Promise<void> {
  const busy = () => lockOwner(lockPath(home), STALE_MS) !== undefined
  if (!busy()) return
  sayWaiting()
  if (!(await waitFor(async () => (busy() ? undefined : true), WAIT_MS))) throw stillBusy(home)
}
