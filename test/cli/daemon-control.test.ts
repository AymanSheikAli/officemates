import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeDaemon, startDaemonDetached, stopDaemon } from '../../src/cli/daemon-control'
import { homePaths } from '../../src/shared/paths'
import { fixtureDaemons, killFixtureDaemons, writeDummyConfig } from '../mcp/fake-daemon'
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
    expect(fixtureDaemons(log)).toHaveLength(1)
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
