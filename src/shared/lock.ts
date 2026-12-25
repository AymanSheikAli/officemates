import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { isRunning, pidAlive, systemProcessSource } from './process'

// Exclusive lock files (O_EXCL create). The lock of a process that is gone, or one that is older than staleMs,
// is abandoned: the next one who wants it takes it over. Used wherever a second one would do harm: the daemon,
// the background start of the office and the daemon, the setup, and the one writer of a resident's conversation.

/** A lock that cannot be read may be half written. After this long, nobody is going to finish it. */
const UNREADABLE_STALE_MS = 5_000

const system = { pidAlive, processSource: systemProcessSource() }

export interface LockHandle {
  path: string
  release(): void
}

export interface LockOwner {
  pid: number
  /** When that process started; missing where the system does not tell. */
  start?: string
  ts: number
}

function readLock(path: string): LockOwner | undefined {
  try {
    const { pid, start, ts } = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockOwner>
    if (typeof pid !== 'number' || typeof ts !== 'number') return undefined
    return { pid, ts, ...(typeof start === 'string' ? { start } : {}) }
  } catch {
    return undefined
  }
}

const holds = (owner: LockOwner, staleMs: number): boolean =>
  Date.now() - owner.ts <= staleMs && isRunning(owner, system)

/** Whether the file has been there for longer than writing it can take. */
function isOldFile(path: string): boolean {
  const since = statSync(path, { throwIfNoEntry: false })?.mtimeMs
  return since !== undefined && Date.now() - since > UNREADABLE_STALE_MS
}

function isAbandoned(path: string, staleMs: number): boolean {
  const owner = readLock(path)
  return owner ? !holds(owner, staleMs) : isOldFile(path)
}

/** Creates the file, unless there is one. */
function create(path: string, content: string): boolean {
  let fd: number
  try {
    fd = openSync(path, 'wx', 0o600)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  }
  try {
    writeSync(fd, content)
  } finally {
    closeSync(fd)
  }
  return true
}

/**
 * Several programs can find the same abandoned lock, and the slowest must not remove the one that the fastest has
 * taken by then. So only who creates a second file next to it may remove it, and looks once more before.
 */
function removeAbandoned(path: string, staleMs: number): void {
  const claim = `${path}.claim`
  if (!create(claim, '')) {
    // It is there for an instant, unless its program was killed right then.
    if (isOldFile(claim)) rmSync(claim, { force: true })
    return
  }
  try {
    if (isAbandoned(path, staleMs)) rmSync(path, { force: true })
  } finally {
    rmSync(claim, { force: true })
  }
}

/** Who holds the lock right now, if anyone (an abandoned lock counts as free). */
export function lockOwner(path: string, staleMs = Number.POSITIVE_INFINITY): LockOwner | undefined {
  const owner = readLock(path)
  return owner && holds(owner, staleMs) ? owner : undefined
}

export function tryAcquireLock(path: string, staleMs = Number.POSITIVE_INFINITY): LockHandle | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const { pid } = process
  const start = system.processSource.info(pid)?.start
  for (let attempt = 0; attempt < 3; attempt++) {
    if (create(path, JSON.stringify({ pid, start, ts: Date.now() }))) {
      let released = false
      return {
        path,
        release() {
          if (released) return
          released = true
          // Whoever waited for longer than its staleMs may have taken it over.
          if (readLock(path)?.pid === pid) rmSync(path, { force: true })
        },
      }
    }
    if (!isAbandoned(path, staleMs)) return undefined
    removeAbandoned(path, staleMs)
  }
  return undefined
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function acquireLock(
  path: string,
  opts: { timeoutMs: number; staleMs?: number; pollMs?: number },
): Promise<LockHandle | undefined> {
  const deadline = Date.now() + opts.timeoutMs
  for (;;) {
    const lock = tryAcquireLock(path, opts.staleMs)
    if (lock) return lock
    if (Date.now() >= deadline) return undefined
    await sleep(opts.pollMs ?? 100)
  }
}
