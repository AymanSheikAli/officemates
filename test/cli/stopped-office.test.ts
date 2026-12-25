import { describe, expect, it, vi } from 'vitest'
import type { CliRun, TestComputer } from './helpers'
import { realOffices } from './real-offices'

// What the commands say while the office of this computer does not run, and to somebody who is in it already.
// Real processes, like in up.test.ts.

const { office, computer, run, hubState, machine, foregroundHub } = realOffices()

const firstLine = (res: CliRun): string => res.stdout.split('\n')[0] ?? ''

async function runs(c: TestComputer, ...args: string[]): Promise<CliRun> {
  const res = await run(c, ...args)
  expect(res.code, res.stdout + res.stderr).toBe(0)
  return res
}

describe('an office that was stopped', () => {
  it('is what commands with codes and links say first, with the command that starts it', async () => {
    const c = await office()
    expect(firstLine(await runs(c, 'invite'))).not.toContain('not running')
    await runs(c, 'down')
    for (const args of [['invite'], ['link', 'cursor'], ['hub', 'login-link']])
      expect(firstLine(await runs(c, ...args)), args.join(' ')).toBe(
        'The office is not running. Start it: officemates up',
      )
    const signedOut = await runs(c, 'hub', 'sign-out-all')
    expect(signedOut.stdout).toContain('Connected apps: cursor\nTheir tokens still work.')
    expect(signedOut.stdout).not.toMatch(/mcp\s+approved/)
    expect((await run(c, 'status')).stdout).toContain('does not run. Start it: officemates up')
  }, 60_000)

  it('is no fault for doctor after `officemates down`, and one after a crash', async () => {
    const c = await office()
    await runs(c, 'down')
    const stopped = await runs(c, 'doctor')
    expect(stopped.stdout).not.toMatch(/FAIL|broken/)
    expect(stopped.stdout).toContain('The office is stopped. Start it: officemates up')

    await runs(c, 'up', '--no-open')
    process.kill(hubState(c).pid, 'SIGKILL')
    await vi.waitFor(async () => expect((await run(c, 'doctor')).code).toBe(1), { timeout: 10_000 })
    expect((await run(c, 'doctor')).stdout).toMatch(
      /FAIL {2}the office on this computer is not running\n\s+Start it: officemates up/,
    )
  }, 60_000)

  it('is started again as a service when it ran as one', async () => {
    const c = computer()
    const hub = await foregroundHub(c)
    const gone = new Promise((r) => hub.once('exit', r))
    hub.kill('SIGTERM')
    await gone
    expect(firstLine(await runs(c, 'invite'))).toBe(
      'The office is not running. Start it: officemates up. If it ran as a service, start that again instead',
    )
  })

  it('is looked for at the user it runs as when there is none here', async () => {
    const c = computer()
    for (const args of [['hub', 'login-link'], ['invite'], ['link', 'cursor']]) {
      const res = await run(c, ...args)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('there is no office in ~/.officemates-hub')
      expect(res.stderr).toContain('sudo -iu <user> officemates')
    }
  })
})

describe('joining the office this computer is in', () => {
  it('says so and changes nothing, however the address of this computer is written', async () => {
    const c = await office()
    const before = machine(c)
    const { port } = new URL(before.hubUrl)
    const ways = [
      `http://localhost:${port}`,
      `127.0.0.1:${port}`,
      `https://localhost:${port}`,
      `[::1]:${port}`,
    ]
    for (const address of ways) {
      const res = await runs(c, 'join', address, 'ABCD-EFGH-JK')
      expect(res.stdout, address).toBe(
        'This computer is already in this office. Start Claude Code in a project, and it shows up there.\n',
      )
      expect(res.stderr).toBe('')
    }
    expect(machine(c)).toEqual(before)
    await runs(c, 'down')
    const down = await runs(c, 'join', `http://localhost:${port}`, 'ABCD-EFGH-JK')
    expect(down.stdout).toMatch(/already in this office\..*\nThe office does not answer right now/)
    expect(down.stdout).not.toContain('--force')
  }, 60_000)
})

describe('a setup of Claude Code that failed', () => {
  it('is not followed by the words for one that worked', async () => {
    const c = computer({ FAKE_CLAUDE_EXIT: '1' })
    const res = await run(c, 'up', '--yes', '--no-open', '--port', '0')
    expect(res.stdout).toContain('officemates setup claude')
    expect(res.stdout).toContain('Next: connect Claude Code to the office.')
    expect(res.stdout).not.toContain('It shows up in the office')
  })

  it('is told by a computer that joins as well', async () => {
    const { stdout } = await runs(await office(), 'invite', '--auto-approve')
    const [, address = '', code = ''] = /officemates join (\S+) (\S+)/.exec(stdout) ?? []
    const joins = computer({ FAKE_CLAUDE_EXIT: '1' })
    const res = await run(joins, 'join', address, code, '--yes')
    expect(res.stdout).toContain('Next: connect Claude Code to the office.')
    expect(res.stdout).not.toContain('It shows up in the office')
  })
})
