import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { version as VERSION } from '../../package.json'
import { probeDaemon, readDaemonPid } from '../../src/cli/daemon-control'
import { writeHubState } from '../../src/cli/hub-state'
import { ALLOW_POLICIES } from '../../src/shared/config'
import { pidAlive } from '../../src/shared/process'
import { realOffices } from './real-offices'

// `officemates up` and `down` with real hub and daemon processes, each test on a computer of its own.

const { cleanups, computer, office, run, hubState, machine, foregroundHub } = realOffices()
const loginToken = (text: string): string | undefined => /\/login#t=(\S+)/.exec(text)?.[1]

/** Another program on this computer that listens on the port (0: any). Returns the port. */
async function occupy(port: number, host: string): Promise<number> {
  const server = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  cleanups.push(() => new Promise((r) => server.close(r)))
  return (server.address() as AddressInfo).port
}

describe('the first run', () => {
  it('changes nothing without a yes, and says how to go on', async () => {
    const c = computer()
    for (const args of [[], ['up']]) {
      const res = await run(c, ...args)
      expect(res.code).toBe(1)
      expect(res.stdout).toMatch(/1\. Start the office on this computer/)
      expect(res.stdout).toMatch(/3\. Add Officemates to Claude Code/)
      expect(res.stdout).toMatch(/Undo: officemates allow read/)
      expect(res.stdout).toContain('officemates up --yes')
    }
    expect(existsSync(c.home)).toBe(false)
    expect(existsSync(c.hubData)).toBe(false)
    expect(existsSync(join(c.root, '.claude'))).toBe(false)
  })

  it('starts the office, joins, connects Claude Code and opens the browser signed in', async () => {
    const c = computer()
    const res = await run(c, 'up', '--yes', '--port', '0')
    expect(res.code, res.stdout + res.stderr).toBe(0)

    const state = hubState(c)
    expect(state).toMatchObject({ host: '127.0.0.1', background: expect.any(String), version: VERSION })
    expect(statSync(c.hubData).mode & 0o777).toBe(0o700)
    const config = machine(c)
    expect(config).toMatchObject({ hubId: state.hubId, policy: ALLOW_POLICIES.work })
    expect((await probeDaemon(c.home))?.connected).toBe(true)

    const settings = JSON.parse(readFileSync(join(c.root, '.claude', 'settings.json'), 'utf8'))
    expect(settings.hooks.Stop).toHaveLength(1)
    expect(readFileSync(join(c.root, 'claude.log'), 'utf8')).toContain('"mcp","add","--scope","user"')

    const token = loginToken(res.stdout)
    await vi.waitFor(() => expect(c.opened()).toEqual([`http://localhost:${state.port}/login#t=${token}`]))
    const login = await fetch(`${state.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: decodeURIComponent(token ?? '') }),
    })
    expect(login.status).toBe(200)
    expect(readFileSync(join(c.hubData, 'hub.log'), 'utf8')).not.toMatch(/login#t=/)
  })

  it('goes on without Claude Code and keeps away from it with --no-setup', async () => {
    const without = computer({ OFFICEMATES_CLAUDE_BIN: '/nonexistent' })
    const res = await run(without, 'up', '--yes', '--no-open', '--port', '0')
    expect(res.code).toBe(0)
    expect(res.stdout).not.toMatch(/Add Officemates to Claude Code/)
    expect(res.stdout).toMatch(/Claude Code was not found/)

    const c = computer()
    const skipped = await run(c, 'up', '--yes', '--no-open', '--no-setup', '--port', '0')
    expect(skipped.code).toBe(0)
    expect(existsSync(join(c.root, '.claude'))).toBe(false)
    expect(skipped.stdout).toContain('officemates setup claude')
  })

  it('does not count chat messages as typed here when other machines can reach the office', async () => {
    const c = computer()
    await foregroundHub(c, '--public-url', 'https://office.example.com')
    const res = await run(c, 'up', '--yes', '--no-open')
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(res.stdout).not.toMatch(/typed by you/)
    expect(machine(c).policy).toEqual(ALLOW_POLICIES.read)
  })

  it('refuses a --port that another program uses', async () => {
    const c = computer()
    const port = await occupy(0, '127.0.0.1')
    const res = await run(c, 'up', '--yes', '--no-open', '--port', String(port))
    expect(res.code).toBe(1)
    expect(res.stderr).toMatch(/used by another program/)
    expect(res.stderr).toContain('officemates up --port <n>')
  })
})

describe('running it again', () => {
  it('leaves what runs alone', async () => {
    const c = await office()
    const [hub, daemon, device] = [hubState(c).pid, readDaemonPid(c.home), machine(c).deviceId]
    const res = await run(c)
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(res.stdout).not.toMatch(/It will now/)
    expect(hubState(c).pid).toBe(hub)
    expect(readDaemonPid(c.home)).toBe(daemon)
    expect(machine(c).deviceId).toBe(device)
    await vi.waitFor(() => expect(loginToken(c.opened()[0] ?? '')).toBe(loginToken(res.stdout)))
  })

  it('brings both back after a crash, as the same computer at the same address', async () => {
    const c = await office()
    const before = hubState(c)
    const device = machine(c).deviceId
    for (const pid of [before.pid, readDaemonPid(c.home) ?? 0]) process.kill(pid, 'SIGKILL')
    const res = await run(c, 'up', '--no-open')
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(hubState(c).pid).not.toBe(before.pid)
    expect(hubState(c)).toMatchObject({ port: before.port, hubId: before.hubId })
    expect(machine(c).deviceId).toBe(device)
  })

  it('moves the office when its port was taken meanwhile, and this computer follows', async () => {
    const c = await office()
    const { port } = hubState(c)
    await run(c, 'down')
    // All IPv6 addresses only: the hub could still bind 127.0.0.1, but `localhost` would lead elsewhere.
    await occupy(port, '::')
    const res = await run(c, 'up', '--no-open')
    expect(res.code, res.stdout + res.stderr).toBe(0)
    const moved = hubState(c)
    expect(moved.port).not.toBe(port)
    expect(res.stdout).toContain(`Another program uses port ${port}, so the office took ${moved.port}.`)
    expect(machine(c).hubUrl).toBe(moved.url)
  })

  it('replaces a background office of another version', async () => {
    const c = await office()
    const old = hubState(c)
    writeHubState(c.hubData, { ...old, version: '0.1.0' })
    const res = await run(c, 'up', '--no-open')
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(pidAlive(old.pid)).toBe(false)
    expect(hubState(c)).toMatchObject({ version: VERSION, port: old.port })
  })

  it('uses a hub that runs in a terminal, and down leaves it to its terminal', async () => {
    const c = await office()
    await run(c, 'down')
    const hub = await foregroundHub(c)
    const res = await run(c, 'up', '--no-open')
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(hubState(c).pid).toBe(hub.pid)
    const second = await run(c, 'hub', '--port', '0')
    expect(second.code).toBe(1)
    expect(second.stderr).toMatch(/already runs at/)
    const down = await run(c, 'down')
    expect(down.code).toBe(0)
    expect(down.stdout).toContain(`still runs in a terminal or as a service (pid ${hub.pid})`)
    expect(hub.exitCode).toBeNull()
  })
})

describe('on a computer of another office', () => {
  it('starts the daemon and says where the office is, or offers a new one when it is gone', async () => {
    const host = await office()
    const invite = await run(host, 'invite', '--auto-approve')
    const code = /Invite code: (\S+)/.exec(invite.stdout)?.[1] ?? ''
    const { url } = hubState(host)
    const c = computer()
    const joined = await run(c, 'join', url, code, '--no-setup')
    expect(joined.code, joined.stdout + joined.stderr).toBe(0)
    expect(machine(c).policy).toEqual(ALLOW_POLICIES.read)
    await run(c, 'down')

    const res = await run(c)
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(res.stdout).toContain(`Open it in a browser: ${url}`)
    expect((await probeDaemon(c.home))?.connected).toBe(true)
    expect(existsSync(c.hubData)).toBe(false)

    await run(host, 'down')
    await run(c, 'down')
    const gone = await run(c)
    expect(gone.code).toBe(1)
    expect(gone.stdout).toContain('officemates up --force')
    const own = await run(c, 'up', '--force', '--yes', '--no-open', '--port', '0')
    expect(own.code, own.stdout + own.stderr).toBe(0)
    expect(own.stdout).toContain(`It leaves the one at ${url}.`)
    expect(machine(c).hubId).toBe(hubState(c).hubId)
  }, 60_000)
})

describe('after an update', () => {
  it('brings the hooks up to date on a computer of another office, too', async () => {
    const host = await office()
    const code = /Invite code: (\S+)/.exec((await run(host, 'invite', '--auto-approve')).stdout)?.[1] ?? ''
    const c = computer()
    const joined = await run(c, 'join', hubState(host).url, code, '--yes')
    expect(joined.code, joined.stdout + joined.stderr).toBe(0)
    const file = join(c.root, '.claude', 'settings.json')
    const settings = JSON.parse(readFileSync(file, 'utf8'))
    expect(settings.hooks.Stop).toHaveLength(1)
    const { Stop: _, ...older } = settings.hooks
    writeFileSync(file, JSON.stringify({ ...settings, hooks: older }))

    expect((await run(c, 'up', '--no-setup')).stdout).not.toContain('Claude Code')
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks).toEqual(older)
    const res = await run(c)
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(res.stdout).toMatch(/Claude Code +connected/)
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks).toEqual(settings.hooks)
  }, 60_000)
})

describe('down', () => {
  it('stops both, and agent sessions do not start the daemon again', async () => {
    const c = await office()
    const pids = [hubState(c).pid, readDaemonPid(c.home) ?? 0]
    const down = await run(c, 'down')
    expect(down.code).toBe(0)
    expect(pids.map(pidAlive)).toEqual([false, false])
    expect((await run(c, 'daemon', 'start', '--quiet')).code).toBe(1)
    const status = await run(c, 'status')
    expect(status.stdout).toMatch(/stopped with `officemates down`/)
    expect(status.stdout).toContain('is on this computer, and does not run')
    expect((await run(c, 'down')).stdout).toMatch(/was not running/)
  })

  it('never signals a program that got the pid of the hub after a reboot', async () => {
    const c = await office()
    await run(c, 'down')
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
    cleanups.push(() => other.kill('SIGKILL'))
    writeHubState(c.hubData, { ...hubState(c), pid: other.pid ?? 0 })
    expect((await run(c, 'down')).stdout).toMatch(/was not running/)
    expect(other.exitCode ?? other.signalCode).toBeNull()
  })
})

describe('settings that cannot be read', () => {
  it('names the way out', async () => {
    const c = await office()
    writeFileSync(join(c.home, 'config.json'), '{"version": 2}')
    const res = await run(c, 'up', '--no-open')
    expect(res.code).toBe(1)
    expect(res.stderr).toContain('officemates up --force')
    const again = await run(c, 'up', '--force', '--yes', '--no-open')
    expect(again.code, again.stdout + again.stderr).toBe(0)
    expect((await probeDaemon(c.home))?.deviceId).toBe(machine(c).deviceId)
  })
})
