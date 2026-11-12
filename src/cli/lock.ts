import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

const UNREADABLE_STALE_MS = 5_000

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

// Exclusive lock files (O_EXCL create). A lock whose owner process is gone, or that is older than
// staleMs, is broken. Used for the daemon auto-start race and the resident single-writer rule.

export interface LockHandle {
  path: string
  release(): void
}

interface LockBody {
  pid: number
  ts: number
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readLock(path: string): LockBody | undefined {
  try {
    const body = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockBody>
    if (typeof body.pid === 'number' && typeof body.ts === 'number') return { pid: body.pid, ts: body.ts }
  } catch {}
  return undefined
}

/** Who holds the lock right now, if anyone (stale locks count as free). */
export function lockOwner(path: string, staleMs = Number.POSITIVE_INFINITY): LockBody | undefined {
  const body = readLock(path)
  if (!body) return undefined
  if (!pidAlive(body.pid) || Date.now() - body.ts > staleMs) return undefined
  return body
}

export function tryAcquireLock(path: string, staleMs = Number.POSITIVE_INFINITY): LockHandle | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }))
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
        path,
        release() {
          if (released) return
          released = true
          // Only remove the file if it is still ours (a stale-lock breaker may have replaced it).
          if (readLock(path)?.pid === process.pid) {
            try {
              unlinkSync(path)
            } catch {}
          }
        },
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const owner = readLock(path)
      // An unreadable lock may be mid-write by its owner: only break it once it is clearly abandoned.
      const stale = owner
        ? !pidAlive(owner.pid) || Date.now() - owner.ts > staleMs
        : Date.now() - mtimeMs(path) > UNREADABLE_STALE_MS
      if (!stale) return undefined
      try {
        unlinkSync(path)
      } catch {}
    }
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
