import { fork } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireLock, lockOwner, tryAcquireLock } from '../../src/shared/lock'
import { systemProcessSource } from '../../src/shared/process'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'om-lock-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const NOBODY = 2 ** 22 + 12345
/** A process that runs for as long as the test does. */
const RUNNING = { pid: process.ppid, start: systemProcessSource().info(process.ppid)?.start }

const written = (path: string, owner: object): string => {
  writeFileSync(path, JSON.stringify({ ts: Date.now(), ...owner }))
  return path
}

describe('a lock', () => {
  it('is exclusive, reports its owner and releases only its own lock', () => {
    const path = join(tempDir(), 'x.lock')
    const a = tryAcquireLock(path)
    expect(a).toBeDefined()
    expect(tryAcquireLock(path)).toBeUndefined()
    expect(lockOwner(path)?.pid).toBe(process.pid)
    a?.release()
    expect(existsSync(path)).toBe(false)
    const b = tryAcquireLock(path)
    a?.release()
    expect(existsSync(path)).toBe(true)
    b?.release()
  })

  it('is respected for as long as its owner runs, unless it is older than the caller accepts', () => {
    const path = written(join(tempDir(), 'x.lock'), { ...RUNNING, ts: Date.now() - 60_000 })
    expect(lockOwner(path)?.pid).toBe(RUNNING.pid)
    expect(tryAcquireLock(path)).toBeUndefined()
    expect(lockOwner(path, 30_000)).toBeUndefined()
    expect(tryAcquireLock(path, 30_000)).toBeDefined()
  })

  it('is taken over from a process that is gone, also when another one has its number now', () => {
    const dir = tempDir()
    for (const [name, owner] of Object.entries({
      gone: { pid: NOBODY },
      number: { pid: RUNNING.pid, start: 'before the power cut' },
      // A container gives the same numbers again each time.
      own: { pid: process.pid, start: 'before the power cut' },
    })) {
      const path = written(join(dir, name), owner)
      expect(lockOwner(path), name).toBeUndefined()
      expect(tryAcquireLock(path), name).toBeDefined()
      expect(lockOwner(path)?.pid, name).toBe(process.pid)
    }
  })

  it('waits for one that is being written, and takes over one that nobody finishes', async () => {
    const path = join(tempDir(), 'x.lock')
    writeFileSync(path, '')
    expect(tryAcquireLock(path)).toBeUndefined()
    expect(await acquireLock(path, { timeoutMs: 200, pollMs: 20 })).toBeUndefined()
    const longAgo = Date.now() / 1000 - 60
    utimesSync(path, longAgo, longAgo)
    expect(tryAcquireLock(path)).toBeDefined()
  })

  it('is taken over by exactly one of several programs that find it at the same moment', async () => {
    const rounds = 2000
    const dir = tempDir()
    for (let round = 0; round < rounds; round++) written(join(dir, `${round}.lock`), { pid: NOBODY })
    const startAt = process.hrtime.bigint() + 1_500_000_000n
    const racers = [1, 2, 3].map(() =>
      fork(resolve(__dirname, 'fixtures/lock-racer.ts'), [dir, String(rounds), String(startAt)], {
        execArgv: ['--import', 'tsx'],
      }),
    )
    cleanups.push(() => {
      for (const racer of racers) racer.kill()
    })
    const won = racers.map(
      (racer) =>
        new Promise<number[]>((done, fail) => {
          racer.once('message', (list) => done(list as number[]))
          racer.once('exit', (code) => fail(new Error(`a program ended with code ${code}`)))
        }),
    )
    const winners = new Array<number>(rounds).fill(0)
    for (const round of (await Promise.all(won)).flat()) winners[round] = (winners[round] ?? 0) + 1
    expect(winners.filter((n) => n !== 1)).toEqual([])
    expect(readdirSync(dir).filter((f) => f.endsWith('.claim'))).toEqual([])
  }, 30_000)
})
