import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { probeDaemon } from '../../src/cli/daemon-control'
import { writeHubState } from '../../src/cli/hub-state'
import { HubDb } from '../../src/hub/db'
import { tryAcquireLock } from '../../src/shared/lock'
import { homePaths } from '../../src/shared/paths'
import { pidAlive } from '../../src/shared/process'
import type { TestComputer } from './helpers'
import { realOffices } from './real-offices'

// `officemates up` and `down` when something is in the way: another `up`, a closed pipe, a revoked computer,
// another office at the same address. Real processes, like in up.test.ts.

const { bundle, cleanups, computer, office, run, hubState, machine, foregroundHub } = realOffices()

const FIRST_RUN = ['up', '--yes', '--no-open', '--port', '0']
const settingsOf = (c: TestComputer) => join(c.root, '.claude', 'settings.json')

function withSettings(c: TestComputer, text: string): TestComputer {
  mkdirSync(join(c.root, '.claude'))
  writeFileSync(settingsOf(c), text)
  return c
}

/** Uses the database of an office that does not run. */
function inHubDb<T>(c: TestComputer, use: (db: HubDb) => T): T {
  const db = HubDb.open(c.hubData, { create: false })
  try {
    return use(db)
  } finally {
    db.close()
  }
}

/** Runs a command whose output can be followed meanwhile. */
function follow(c: TestComputer, ...args: string[]) {
  const child = spawn(process.execPath, [bundle, ...args], { env: c.env, stdio: ['ignore', 'pipe', 'pipe'] })
  cleanups.push(() => child.kill('SIGKILL'))
  let text = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (d: Buffer) => {
      text += d.toString()
    })
  const ended = new Promise<number | null>((resolve) => {
    child.once('close', resolve)
  })
  return {
    signal: (name: NodeJS.Signals) => child.kill(name),
    says: (words: string) => vi.waitUntil(() => text.includes(words), { timeout: 20_000 }),
    works: async () => expect(await ended, text).toBe(0),
  }
}

describe('two at once', () => {
  it('set up one computer, and undoing it leaves nothing', async () => {
    const original = '{"model":"opus"}\n'
    const c = withSettings(computer(), original)
    const both = await Promise.all([run(c, ...FIRST_RUN), run(c, ...FIRST_RUN)])
    for (const res of both) expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(readdirSync(c.home).filter((f) => f.startsWith('device.key'))).toEqual(['device.key'])

    const undo = await run(c, 'uninstall', 'claude')
    expect(undo.code, undo.stdout + undo.stderr).toBe(0)
    expect(readFileSync(settingsOf(c), 'utf8')).toBe(original)
    expect(JSON.parse(readFileSync(join(c.root, '.claude.json'), 'utf8')).mcpServers).toEqual({})
    await run(c, 'down')
    expect(inHubDb(c, (db) => db.listDevices())).toHaveLength(1)
  }, 60_000)

  it('start over once with --force', async () => {
    const c = await office()
    const before = machine(c).deviceId
    // Both wait for something else to finish. Then the second one stands still while the first one works.
    const other = tryAcquireLock(join(homePaths(c.home).runDir, 'setup.lock'))
    const again = () => follow(c, 'up', '--yes', '--no-open', '--force')
    const first = again()
    const second = again()
    for (const up of [first, second]) await up.says('Waiting for it to finish')
    second.signal('SIGSTOP')
    other?.release()
    await first.works()
    second.signal('SIGCONT')
    await second.works()
    expect((await probeDaemon(c.home))?.deviceId).toBe(machine(c).deviceId)
    expect(machine(c).deviceId).not.toBe(before)
    await run(c, 'down')
    expect(inHubDb(c, (db) => db.listDevices())).toHaveLength(2)
  }, 60_000)
})

describe('a first run after ~/.officemates was deleted', () => {
  it('repairs the setup of Claude Code, so that it can be undone again', async () => {
    const c = withSettings(computer(), '{"model":"opus"}')
    await run(c, 'setup', 'claude', '--yes')
    rmSync(c.home, { recursive: true })
    const res = await run(c, ...FIRST_RUN)
    expect(res.stdout).toMatch(/Claude Code\s+connected/)
    const doctor = await run(c, 'doctor')
    expect(doctor.stdout).toContain('connected through your Claude Code user settings')
    await run(c, 'uninstall', 'claude')
    expect(JSON.parse(readFileSync(settingsOf(c), 'utf8'))).toEqual({ model: 'opus' })
  }, 60_000)
})

describe('a home folder with other letters and no UTF-8 locale', () => {
  it('does not hide the office from down', async () => {
    const c = await office({ LANG: 'C', LC_ALL: undefined, LC_CTYPE: undefined }, 'Zoé')
    const { pid } = hubState(c)
    const down = await run(c, 'down')
    expect(down.stdout).toMatch(/Office\s+stopped/)
    expect(pidAlive(pid)).toBe(false)
  })
})

describe('an office whose process cannot be told', () => {
  it('is not called stopped or started when it still answers', async () => {
    const c = await office()
    const state = hubState(c)
    writeHubState(c.hubData, { ...state, background: 'another-start', version: '0.1.9' })
    const down = await run(c, 'down')
    expect(down.code).toBe(1)
    expect(down.stdout).toContain(`kill ${state.pid}`)
    const up = await run(c, 'up', '--no-open')
    expect(up.code).toBe(1)
    expect(up.stdout).not.toMatch(/started at/)
    expect(up.stderr).toContain(`kill ${state.pid}`)
    writeHubState(c.hubData, state)
  })
})

describe('output that nobody reads', () => {
  /** Runs the command in a shell that closes the pipe after the first line. */
  const firstLine = (c: TestComputer, ...args: string[]) =>
    new Promise<{ stdout: string; stderr: string }>((resolve) => {
      const script = 'node=$1; shift; "$node" "$@" | head -n 1'
      const child = spawn('/bin/sh', ['-c', script, 'sh', process.execPath, bundle, ...args], { env: c.env })
      const text = { stdout: '', stderr: '' }
      child.stdout.on('data', (d: Buffer) => {
        text.stdout += d.toString()
      })
      child.stderr.on('data', (d: Buffer) => {
        text.stderr += d.toString()
      })
      child.once('close', () => resolve(text))
    })

  it('does not stop a first run half way', async () => {
    const c = computer()
    const up = await firstLine(c, ...FIRST_RUN)
    expect(up.stderr).toBe('')
    expect((await probeDaemon(c.home))?.connected).toBe(true)
    expect(existsSync(settingsOf(c))).toBe(true)
    const status = await firstLine(c, 'status')
    expect(status.stdout).toMatch(/^Office .*\n$/)
    expect(status.stderr).toBe('')
  })
})

describe('an office that does not let this computer in', () => {
  it('names the command that connects a revoked computer again', async () => {
    const c = await office()
    await run(c, 'down')
    inHubDb(c, (db) => db.revokeDevice(machine(c).deviceId, Date.now()))
    const res = await run(c, 'up', '--no-open')
    expect(res.code).toBe(1)
    expect(res.stdout).toContain('To connect this computer again: officemates up --force')
    const again = await run(c, 'up', '--force', '--yes', '--no-open')
    expect(again.code, again.stdout + again.stderr).toBe(0)
  }, 60_000)

  it('is told from another office at the same address', async () => {
    const host = await office()
    const { port, url } = hubState(host)
    const code = /Invite code: (\S+)/.exec((await run(host, 'invite', '--auto-approve')).stdout)?.[1] ?? ''
    const c = computer()
    await run(c, 'join', url, code, '--no-setup')
    await run(host, 'down')
    const other = computer()
    await foregroundHub(other, '--port', String(port))
    const res = await run(c, 'up')
    expect(res.code).toBe(1)
    expect(res.stdout).toContain(`A different office answers at this address (${hubState(other).hubId})`)
    expect(res.stdout).toContain('officemates join <address> <code> --force')
    expect(res.stdout).not.toContain('does not answer')
  }, 60_000)
})

describe('an office that listens on another address of this computer now', () => {
  it('is followed, also when up starts it there again', async () => {
    const c = await office()
    const { port } = hubState(c)
    await run(c, 'down')
    const hub = await foregroundHub(c, '--host', '::1', '--port', String(port))
    for (const stop of [() => hub.kill('SIGTERM'), () => run(c, 'down')]) {
      const res = await run(c, 'up', '--no-open')
      expect(res.code, res.stdout + res.stderr).toBe(0)
      expect(machine(c).hubUrl).toBe(`http://[::1]:${port}`)
      const { pid } = hubState(c)
      await stop()
      await vi.waitFor(() => expect(pidAlive(pid)).toBe(false), 10_000)
    }
  }, 60_000)
})

describe('folders that were there before', () => {
  it('are closed for other users, and doctor names one that is open', async () => {
    const c = computer()
    for (const dir of [c.home, c.hubData]) {
      mkdirSync(dir)
      chmodSync(dir, 0o755)
    }
    await run(c, ...FIRST_RUN)
    const modes = [c.home, c.hubData].map((dir) => statSync(dir).mode & 0o777)
    expect(modes).toEqual([0o700, 0o700])
    chmodSync(c.hubData, 0o750)
    const doctor = await run(c, 'doctor')
    expect(doctor.stdout).toContain('~/.officemates-hub is open to other users (750)')
    expect(doctor.stdout).toContain(`chmod 700 ${c.hubData}`)
  })
})
