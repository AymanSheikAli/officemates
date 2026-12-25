import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect } from 'vitest'
import { type HubRunState, readHubState } from '../../src/cli/hub-state'
import { loadMachineConfig } from '../../src/shared/config'
import { buildBundle } from '../e2e-local/helpers'
import { type CliRun, runCli, type TestComputer, testComputer } from './helpers'

type Env = Record<string, string | undefined>

/**
 * Computers with real hub and daemon processes, started from a bundle like the one people install. Call it
 * once per test file: it builds the bundle and stops everything after each test.
 */
export function realOffices() {
  const dist = mkdtempSync(join(tmpdir(), 'om-dist-'))
  const bundle = join(dist, 'cli.mjs')
  beforeAll(() => {
    buildBundle(dist)
  })
  afterAll(() => rmSync(dist, { recursive: true, force: true }))

  const cleanups: Array<() => Promise<unknown> | unknown> = []
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c()
  })

  const run = (c: TestComputer, ...args: string[]): Promise<CliRun> => runCli(args, { env: c.env, bundle })

  /** A computer without anything of Officemates; `user` is the name of its home folder. */
  function computer(extra?: Env, user = 'user'): TestComputer {
    const root = mkdtempSync(join(tmpdir(), 'om-up-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, user))
    const c = testComputer(join(root, user), extra)
    cleanups.push(() => run(c, 'down'))
    return c
  }

  /** A first run that worked. */
  async function office(extra?: Env, user?: string): Promise<TestComputer> {
    const c = computer(extra, user)
    const res = await run(c, 'up', '--yes', '--no-open', '--port', '0')
    expect(res.code, res.stdout + res.stderr).toBe(0)
    return c
  }

  function hubState(c: TestComputer): HubRunState {
    const state = readHubState(c.hubData)
    if (!state) throw new Error('no hub state')
    return state
  }

  const machine = (c: TestComputer) => loadMachineConfig(join(c.home, 'config.json'))

  /** A hub that somebody runs in a terminal. */
  async function foregroundHub(c: TestComputer, ...args: string[]): Promise<ChildProcess> {
    const child = spawn(process.execPath, [bundle, 'hub', '--port', '0', ...args], {
      env: c.env,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    cleanups.push(() => child.kill('SIGKILL'))
    await new Promise<void>((resolve) => {
      let text = ''
      child.stdout.on('data', (d: Buffer) => {
        text += d.toString()
        if (text.includes('Stop with Ctrl-C')) resolve()
      })
    })
    return child
  }

  return { bundle, cleanups, run, computer, office, hubState, machine, foregroundHub }
}
