import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeDaemon, startDaemonDetached, stopDaemon } from '../../src/cli/daemon-control'
import { acquireLock, lockOwner, pidAlive, tryAcquireLock } from '../../src/cli/lock'
import { homePaths } from '../../src/shared/paths'
import { writeDummyConfig } from '../mcp/fake-daemon'
import { cleanEnv, ROOT } from './helpers'

const FIXTURE = join(ROOT, 'test/mcp/fixtures/fake-officemates.mjs')
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

function temp(prefix = 'om-dc-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

function killFixtureDaemons(log: string): void {
  if (!existsSync(log)) return
  for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
    const rec = JSON.parse(line) as { pid: number; kind: string }
    if (rec.kind === 'run' && pidAlive(rec.pid)) process.kill(rec.pid, 'SIGTERM')
  }
}

describe('lock files', () => {
  it('is exclusive, reports its owner and releases only its own lock', () => {
    const dir = temp()
    const path = join(dir, 'x.lock')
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

  it('breaks locks of dead processes, old locks and abandoned empty files', async () => {
    const dir = temp()
    const path = join(dir, 'y.lock')
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, ts: Date.now() }))
    expect(lockOwner(path)).toBeUndefined()
    const l = tryAcquireLock(path)
    expect(l).toBeDefined()
    l?.release()
    writeFileSync(path, JSON.stringify({ pid: process.pid, ts: Date.now() - 60_000 }))
    expect(tryAcquireLock(path)).toBeUndefined()
    const old = tryAcquireLock(path, 30_000)
    expect(old).toBeDefined()
    old?.release()
    writeFileSync(path, '')
    expect(tryAcquireLock(path)).toBeUndefined()
    const waited = await acquireLock(path, { timeoutMs: 200, pollMs: 20 })
    expect(waited).toBeUndefined()
  })
})

describe('daemon auto-start', () => {
  it('starts exactly one detached daemon for concurrent starters, then stops it', async () => {
    const home = temp('om-home-')
    writeDummyConfig(home)
    const log = join(home, 'fake.log')
    cleanups.push(() => killFixtureDaemons(log))
    const env = cleanEnv({ OFFICEMATES_HOME: home, FAKE_OM_LOG: log })
    const launch = { command: process.execPath, args: [FIXTURE] }
    const results = await Promise.all(
      [1, 2, 3].map(() => startDaemonDetached(home, { launch, env, timeoutMs: 10_000 })),
    )
    expect(results.filter((r) => r.status === 'started')).toHaveLength(1)
    expect(results.every((r) => r.hello.machine === 'fakebox')).toBe(true)
    const runs = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter((l) => (JSON.parse(l) as { kind: string }).kind === 'run')
    expect(runs).toHaveLength(1)
    expect(existsSync(join(homePaths(home).runDir, 'daemon-start.lock'))).toBe(false)
    expect(await stopDaemon(home)).toBe('stopped')
    expect(await probeDaemon(home)).toBeUndefined()
    expect(await stopDaemon(home)).toBe('not-running')
  })

  it('reports a daemon that dies during startup with its output', async () => {
    const home = temp('om-home-')
    writeDummyConfig(home)
    const launch = {
      command: process.execPath,
      args: ['-e', 'console.error("boom: no hub config"); process.exit(3)'],
    }
    await expect(startDaemonDetached(home, { launch, env: cleanEnv(), timeoutMs: 5_000 })).rejects.toThrow(
      /exit code 3[\s\S]*boom/,
    )
  })
})
