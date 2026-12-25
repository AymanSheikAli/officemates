import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseCommandArgs } from '../../src/cli/args'
import { COMMANDS, helpText, main } from '../../src/cli/main'
import { writeResidentState } from '../../src/resident/state'
import { FakeDaemon, removeHome, tempHome, writeDummyConfig } from '../mcp/fake-daemon'
import { cleanEnv, runCli } from './helpers'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

function home(joined = true): string {
  const h = tempHome('om-cmd-')
  if (joined) writeDummyConfig(h)
  cleanups.push(() => removeHome(h))
  return h
}

describe('argument parsing and dispatch', () => {
  it('parses options strictly with friendly errors', () => {
    const p = parseCommandArgs('x', ['--port', '9', 'pos', '-h'], { port: { type: 'string' } })
    expect(p).toEqual({ values: { port: '9' }, positionals: ['pos'], help: true })
    expect(() => parseCommandArgs('x', ['--nope'], {})).toThrow(/Unknown option '--nope'/)
    expect(() => parseCommandArgs('x', ['a', 'b'], {}, { maxPositionals: 1 })).toThrow(
      /unexpected argument 'b'/,
    )
    expect(() => parseCommandArgs('x', ['--port'], { port: { type: 'string' } })).toThrow(/argument missing/)
  })

  it('lists every command in the help and knows the version', async () => {
    const help = helpText()
    for (const name of Object.keys(COMMANDS)) expect(help).toContain(`  ${name}`)
    const listed = [...help.matchAll(/^ {2}([a-z]+) {2}/gm)].map((m) => m[1])
    expect(listed.slice(0, 4)).toEqual(['up', 'join', 'allow', 'status'])
    const version = await runCli(['--version'])
    expect(version.code).toBe(0)
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
    const unknown = await runCli(['joinn'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toMatch(/Did you mean 'join'/)
    const sub = await runCli(['help', 'resident'])
    expect(sub.stdout).toMatch(/--max-budget-usd/)
  })

  it('keeps stdout clean for the protocol commands', async () => {
    const mcpHelp = await runCli(['mcp', '--help'])
    expect(mcpHelp.stdout).toBe('')
    expect(mcpHelp.stderr).toMatch(/stdio|stdin/)
    const hook = await runCli(['hook', 'SessionStart'], {
      env: cleanEnv({ OFFICEMATES_HOME: home(false) }),
      input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'startup' }),
    })
    expect(hook).toMatchObject({ code: 0, stdout: '' })
  })

  it('main() returns exit codes without exiting the process', async () => {
    const quiet = [
      vi.spyOn(process.stdout, 'write').mockReturnValue(true),
      vi.spyOn(process.stderr, 'write').mockReturnValue(true),
    ]
    try {
      expect(await main(['uninstall'])).toBe(2)
      expect(await main(['config', 'set', 'hubUrl', 'x'])).toBe(2)
      expect(await main(['setup', 'claude', '--scope', 'project'])).toBe(2)
    } finally {
      for (const s of quiet) s.mockRestore()
    }
  })
})

describe('status', () => {
  it('shows the hub, the daemon report and residents (text and --json)', async () => {
    const h = home()
    const daemon = await new FakeDaemon(h, {
      status: () => ({
        connected: true,
        approvalsWaiting: 1,
        agents: [
          {
            name: 'backend',
            handle: 'backend@testbox',
            vendor: 'claude-code',
            mode: 'resident',
            online: true,
            state: 'working',
            level: 'collaborate',
            inbox: { pending: 2 },
          },
        ],
      }),
    }).start()
    cleanups.push(() => daemon.stop())
    writeResidentState(join(h, 'resident', 'backend'), {
      version: 1,
      name: 'backend',
      sessionId: '1c31968f-0000-4000-8000-000000000000',
      resumable: true,
      apiKeySource: 'ANTHROPIC_API_KEY',
      turns: 3,
      costUsd: 0.1234,
      updatedAt: Date.now(),
    })
    const env = cleanEnv({ OFFICEMATES_HOME: h })
    const text = await runCli(['status'], { env })
    expect(text.code).toBe(0)
    expect(text.stdout).toMatch(/Computer\s+testbox/)
    expect(text.stdout).toMatch(/connected to the office/)
    expect(text.stdout).toMatch(/backend@testbox\s+claude-code\s+resident\s+working\s+collaborate\s+2/)
    expect(text.stdout).toMatch(/1 approval\(s\) waiting, decide on this computer/)
    expect(text.stdout).toMatch(/auth: API key \(ANTHROPIC_API_KEY\)/)
    const json = JSON.parse((await runCli(['status', '--json'], { env })).stdout) as {
      joined: boolean
      daemon: { running: boolean; status: { agents: unknown[] } }
      residents: { name: string }[]
    }
    expect(json).toMatchObject({ joined: true, allow: 'read' })
    expect(json.daemon.running).toBe(true)
    expect(json.daemon.status.agents).toHaveLength(1)
    expect(json.residents[0]?.name).toBe('backend')
  })

  it('explains a machine that has not joined', async () => {
    const res = await runCli(['status'], { env: cleanEnv({ OFFICEMATES_HOME: home(false) }) })
    expect(res.code).toBe(0)
    expect(res.stdout).toMatch(/has not joined an office yet/)
  })
})

describe('doctor', () => {
  it('reports each check as JSON and fails when the hub is unreachable', async () => {
    const h = home()
    const daemon = await new FakeDaemon(h).start()
    cleanups.push(() => daemon.stop())
    const res = await runCli(['doctor', '--json'], {
      env: cleanEnv({
        OFFICEMATES_HOME: h,
        OFFICEMATES_CLAUDE_BIN: '/nonexistent',
        OFFICEMATES_CODEX_BIN: '/nonexistent',
      }),
    })
    expect(res.code).toBe(1)
    const report = JSON.parse(res.stdout) as { ok: boolean; checks: { id: string; status: string }[] }
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c.status]))
    expect(report.ok).toBe(false)
    expect(byId).toMatchObject({
      node: 'ok',
      home: 'ok',
      config: 'ok',
      key: 'fail',
      daemon: 'ok',
      tls: 'ok',
      hub: 'fail',
      claude: 'info',
    })
  })
})

describe('config get/set', () => {
  it('changes only the settable keys, with validation', async () => {
    const h = home()
    const env = cleanEnv({ OFFICEMATES_HOME: h })
    // A config file without the setting gets the strict default (it was collaborate before).
    expect((await runCli(['config', 'get', 'policy.maxLevel'], { env })).stdout.trim()).toBe('observe')
    const set = await runCli(['config', 'set', 'policy.maxLevel', 'trusted'], { env })
    expect(set.code).toBe(0)
    expect((await runCli(['config', 'get', 'policy.maxLevel'], { env })).stdout.trim()).toBe('trusted')
    expect((await runCli(['config', 'set', 'shareActivity', 'loud'], { env })).code).toBe(2)
    expect((await runCli(['config', 'set', 'hubUrl', 'http://x'], { env })).code).toBe(2)
    expect((await runCli(['config', 'get', 'nope'], { env })).code).toBe(2)
    const raw = JSON.parse(readFileSync(join(h, 'config.json'), 'utf8')) as { policy: { maxLevel: string } }
    expect(raw.policy.maxLevel).toBe('trusted')
  })

  it('reports an invalid config file', async () => {
    const h = home(false)
    writeFileSync(join(h, 'config.json'), '{"version": 2}')
    const res = await runCli(['config', 'get'], { env: cleanEnv({ OFFICEMATES_HOME: h }) })
    expect(res.code).toBe(1)
    expect(res.stderr).toMatch(/is not valid/)
  })
})

describe('daemon command', () => {
  it('reports status without a daemon and refuses to run before joining', async () => {
    const h = home(false)
    const env = cleanEnv({ OFFICEMATES_HOME: h })
    const st = await runCli(['daemon', 'status'], { env })
    expect(st.code).toBe(3)
    expect(st.stdout).toMatch(/not running/)
    const run = await runCli(['daemon'], { env })
    expect(run.code).toBe(1)
    expect(run.stderr).toMatch(/not joined/)
    const dir = mkdtempSync(join(tmpdir(), 'om-x-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    expect((await runCli(['daemon', 'restart'], { env })).code).toBe(2)
  })
})
