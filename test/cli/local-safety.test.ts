import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { autostartDaemon, probeDaemon } from '../../src/cli/daemon-control'
import { pidAlive } from '../../src/cli/lock'
import { writeDummyConfig } from '../mcp/fake-daemon'
import { CLI, cleanEnv, ROOT, runCli } from './helpers'

// Machine-local safety: `daemon stop` is a brake the agents cannot release.

const FIXTURE = join(ROOT, 'test/mcp/fixtures/fake-officemates.mjs')
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

function temp(prefix: string): string {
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

/** A joined home whose daemon is the fake-officemates fixture (a tiny NDJSON daemon). */
function fakeDaemonHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = temp('om-stop-')
  writeDummyConfig(home)
  const log = join(home, 'fake.log')
  cleanups.push(() => killFixtureDaemons(log))
  const env = cleanEnv({
    OFFICEMATES_HOME: home,
    FAKE_OM_LOG: log,
    OFFICEMATES_SELF: JSON.stringify([process.execPath, FIXTURE]),
  })
  return { home, env }
}

describe('daemon stop marker', () => {
  it('keeps agent sessions from starting the daemon again until `officemates daemon start`', async () => {
    const { home, env } = fakeDaemonHome()
    expect((await runCli(['daemon', 'start'], { env })).code).toBe(0)
    expect(await probeDaemon(home)).toBeDefined()

    const stop = await runCli(['daemon', 'stop'], { env })
    expect(stop.code).toBe(0)
    expect(stop.stdout).toContain('officemates daemon start')
    expect(await probeDaemon(home)).toBeUndefined()

    // What an agent session's MCP server does when the socket is not live: run `daemon start --quiet`
    // with the same CLI.
    const hello = await autostartDaemon(home, {
      env,
      launch: { command: process.execPath, args: ['--import', 'tsx', CLI] },
      timeoutMs: 20_000,
    })
    expect(hello).toBeUndefined()
    expect(await probeDaemon(home)).toBeUndefined()
    expect((await runCli(['daemon', 'start', '--quiet'], { env })).code).toBe(1)
    expect(await probeDaemon(home)).toBeUndefined()

    const status = await runCli(['daemon', 'status'], { env })
    expect(status.stdout).toContain('stopped with `officemates daemon stop`')
    expect(status.stdout).toContain('officemates daemon start')

    // Only an explicit start releases the brake.
    expect((await runCli(['daemon', 'start'], { env })).code).toBe(0)
    expect(await probeDaemon(home)).toBeDefined()
    expect((await runCli(['daemon', 'stop'], { env })).code).toBe(0)
    expect((await runCli(['daemon', 'start'], { env })).code).toBe(0)
    expect((await runCli(['daemon', 'start', '--quiet'], { env })).code).toBe(0)
  }, 90_000)
})
