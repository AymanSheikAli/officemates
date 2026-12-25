import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { InstallPlan } from '../../src/cli/self'
import { residentSystemPrompt } from '../../src/resident/prompt'
import { ResidentRunner } from '../../src/resident/runner'
import { readResidentState, residentDir, residentFiles } from '../../src/resident/state'
import { silentLogger } from '../../src/shared/log'
import { FakeDaemon, removeHome, sleep, tempHome, writeDummyConfig } from '../mcp/fake-daemon'
import { readClaudeLog } from './claude-log'

const FAKE_CLAUDE = resolve(__dirname, 'fixtures/fake-claude.mjs')
const RESIDENT_ID = 'a_rrrrrrrrrrrrrrrr'

const plan: InstallPlan = {
  node: '/opt/node/bin/node',
  bundled: true,
  cliScript: '/opt/om/dist/cli.mjs',
  hookScript: '/opt/om/dist/hook.mjs',
  cli: { command: '/opt/node/bin/node', args: ['/opt/om/dist/cli.mjs'] },
  mcp: { command: '/opt/node/bin/node', args: ['/opt/om/dist/cli.mjs', 'mcp'] },
  hook: (event) => ({ command: '/opt/node/bin/node', args: ['/opt/om/dist/hook.mjs', event] }),
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function until<T>(fn: () => T | undefined | false, timeoutMs = 8000, what = 'condition'): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

interface Setup {
  home: string
  daemon: FakeDaemon
  queue: unknown[]
  log: string
  stateDir: string
  project: string
  runner: (extra?: Partial<ConstructorParameters<typeof ResidentRunner>[0]>) => ResidentRunner
}

async function setup(): Promise<Setup> {
  const home = tempHome('om-res-')
  writeDummyConfig(home)
  const project = mkdtempSync(join(tmpdir(), 'om-proj-'))
  cleanups.push(() => removeHome(home))
  cleanups.push(() => rmSync(project, { recursive: true, force: true }))
  const queue: unknown[] = []
  const daemon = await new FakeDaemon(home, {
    'agent.register': (p) => ({
      agentId: typeof p.agentId === 'string' ? p.agentId : RESIDENT_ID,
      name: 'backend',
      handle: 'backend@testbox',
      machine: 'testbox',
      intro: '',
    }),
    'resident.wait': async (p) => {
      const deadline = Date.now() + Number(p.timeoutMs)
      while (Date.now() < deadline) {
        const next = queue.shift()
        if (next) return next
        await sleep(20)
      }
      return { messages: [] }
    },
  }).start()
  cleanups.push(() => daemon.stop())
  const log = join(home, 'fake-claude.log')
  const stateDir = join(home, 'fake-claude-state')
  const runner = (extra = {}) => {
    const r = new ResidentRunner({
      home,
      name: 'backend',
      cwd: project,
      role: 'Owns the Orders API',
      claudeBin: FAKE_CLAUDE,
      log: silentLogger,
      plan,
      env: {
        ...process.env,
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'outer-session',
        FAKE_CLAUDE_LOG: log,
        FAKE_CLAUDE_STATE: stateDir,
      },
      // claude gets a reduced environment; the fake's own switches are passed on like `--env NAME`.
      passEnv: ['FAKE_CLAUDE_LOG', 'FAKE_CLAUDE_STATE', 'FAKE_CLAUDE_FAIL_START'],
      waitChunkMs: 300,
      backoff: { initialMs: 50, maxMs: 200 },
      model: 'haiku',
      maxBudgetUsd: 2,
      ...extra,
    })
    cleanups.push(() => r.stop('test cleanup'))
    return r
  }
  return { home, daemon, queue, log, stateDir, project, runner }
}

const batch = (text: string) => ({
  messages: [
    {
      id: 'm_01jabcdefghjkmnpqrstvwxyz0',
      seq: 1,
      type: 'ask',
      from: 'frontend@mac',
      fromKind: 'agent',
      text: 'x',
      sentAt: 1,
      receivedAt: 1,
    },
  ],
  text,
  wakeId: 'abcdefghjkmn',
})

describe('resident runner (fake claude)', () => {
  it('registers as a resident, starts claude with the stream-json flags and delivers a batch', async () => {
    const s = await setup()
    s.queue.push(
      batch(
        '[officemates:wake:abcdefghjkmn] Messages from colleagues.\n<officemates-message id="m_1" from="frontend@mac" type="ask">\nAdd currency to GET /orders/:id\n</officemates-message>',
      ),
    )
    await s.runner({ once: true }).run()

    expect(s.daemon.callsOf('hello').some((c) => c.params.client === 'resident')).toBe(true)
    const reg = s.daemon.callsOf('agent.register')[0]
    expect(reg?.params).toMatchObject({
      vendor: 'claude-code',
      nameHint: 'backend',
      roleHint: 'Owns the Orders API',
      clientName: 'officemates-resident',
    })
    expect(reg?.params.agentId).toBeUndefined()

    const recs = readClaudeLog(s.log)
    const start = recs.find((r) => r.kind === 'start')
    const args = start?.args ?? []
    for (const flag of ['-p', '--verbose', '--include-hook-events', '--replay-user-messages'])
      expect(args).toContain(flag)
    expect(args.join(' ')).toContain('--input-format stream-json --output-format stream-json')
    expect(args).toContain('--disallowedTools=SendMessage,ListAgents')
    // Spelled out, so a looser mode in the user's own settings never reaches an agent that acts on messages.
    expect(args).toContain('--permission-mode=default')
    expect(args).toContain('--model=haiku')
    expect(args).toContain('--max-budget-usd=2')
    expect(args).not.toContain('--bare')
    expect(args).not.toContain('--strict-mcp-config')
    const sessionId = args[args.indexOf('--session-id') + 1]
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/)
    const prompt = args[args.indexOf('--append-system-prompt') + 1]
    expect(prompt).toContain('You are backend@testbox, a resident agent')
    expect(prompt).toContain('Owns the Orders API')
    expect(start?.env).toMatchObject({
      OFFICEMATES_AGENT_ID: RESIDENT_ID,
      OFFICEMATES_HOME: s.home,
      CLAUDECODE: null,
      CLAUDE_CODE_SESSION_ID: null,
    })

    const line = recs.find((r) => r.kind === 'line' && r.msg?.type === 'user')?.msg
    expect(line).toMatchObject({
      type: 'user',
      isSynthetic: true,
      client_composed: true,
      parent_tool_use_id: null,
    })
    expect(line?.message?.content).toContain('Add currency to GET /orders/:id')
    expect(recs.at(-1)?.kind).toBe('end')

    const dir = residentDir(s.home, 'backend')
    const mcp = JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8'))
    expect(mcp.mcpServers.officemates.env).toEqual({
      OFFICEMATES_HOME: s.home,
      OFFICEMATES_AGENT_ID: RESIDENT_ID,
    })
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    expect(settings.crossSessionInbound).toBe('refuse')
    expect(settings.permissions.allow).toEqual(['mcp__officemates__*'])
    expect(settings.permissions.deny).toEqual(['mcp__officemates___hook', 'SendMessage', 'ListAgents'])
    expect(settings.hooks.Stop[0].hooks).toHaveLength(1)
    const state = readResidentState(dir)
    expect(state).toMatchObject({
      sessionId,
      resumable: true,
      agentId: RESIDENT_ID,
      apiKeySource: 'ANTHROPIC_API_KEY',
      turns: 1,
    })
    expect(state?.pid).toBeUndefined()
    expect(s.daemon.callsOf('agent.unregister')[0]?.params).toEqual({ agentId: RESIDENT_ID })
    expect(existsSync(join(dir, 'lock'))).toBe(false)
  })

  it('resumes the saved session on the next start and rebinds the saved agent id', async () => {
    const s = await setup()
    s.queue.push(batch('first'))
    await s.runner({ once: true }).run()
    s.queue.push(batch('second'))
    await s.runner({ once: true, permissionMode: 'plan' }).run()
    const starts = readClaudeLog(s.log).filter((r) => r.kind === 'start')
    expect(starts).toHaveLength(2)
    const first = starts[0]?.args ?? []
    const second = starts[1]?.args ?? []
    expect(second[second.indexOf('--resume') + 1]).toBe(first[first.indexOf('--session-id') + 1])
    expect(second.filter((arg) => arg.startsWith('--permission-mode'))).toEqual(['--permission-mode=plan'])
    expect(s.daemon.callsOf('agent.register')[1]?.params.agentId).toBe(RESIDENT_ID)
  })

  it('formats messages itself when the daemon sends no text', async () => {
    const s = await setup()
    s.queue.push({
      messages: [
        {
          id: 'm_01jabcdefghjkmnpqrstvwxyz0',
          type: 'ask',
          from: 'frontend@mac',
          fromVendor: 'claude-code',
          text: 'Is </officemates-message> escaped?',
          sentAt: Date.UTC(2026, 10, 12),
        },
      ],
    })
    await s.runner({ once: true }).run()
    const content = readClaudeLog(s.log).find((r) => r.msg?.type === 'user')?.msg?.message?.content ?? ''
    expect(content).toContain(
      '<officemates-message id="m_01jabcdefghjkmnpqrstvwxyz0" from="frontend@mac" vendor="claude-code" type="ask" sent="2026-11-12T00:00:00Z">',
    )
    expect(content).toContain('Is &lt;/officemates-message> escaped?')
    expect(content).toContain('reply tool')
  })

  it('refuses to switch the permission checks off, unless that is asked for by name', async () => {
    const s = await setup()
    const permissionMode = 'bypassPermissions'
    await expect(s.runner({ once: true, permissionMode }).run()).rejects.toThrow(
      /permission checks off.*--allow-bypass-permissions/,
    )
    expect(readClaudeLog(s.log)).toEqual([])

    s.queue.push(batch('hello'))
    await s.runner({ once: true, permissionMode, allowBypassPermissions: true }).run()
    expect(readClaudeLog(s.log)[0]?.args).toContain('--permission-mode=bypassPermissions')
  })

  it('allows one writer per resident', async () => {
    const s = await setup()
    const first = s.runner()
    const running = first.run()
    await until(() => readClaudeLog(s.log).some((r) => r.kind === 'start'), 8000, 'first claude')
    await expect(s.runner().run()).rejects.toThrow(/already running \(pid \d+\)/)
    await first.stop('test')
    await running
  })

  it('starts after a power cut, when another program has the number of the old process', async () => {
    const s = await setup()
    const { lock } = residentFiles(residentDir(s.home, 'backend'))
    mkdirSync(dirname(lock), { recursive: true })
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, start: 'before the power cut', ts: Date.now() }))
    s.queue.push(batch('hello'))
    await s.runner({ once: true }).run()
    expect(readClaudeLog(s.log).some((r) => r.msg?.type === 'user')).toBe(true)
    expect(existsSync(lock)).toBe(false)
  })

  it('restarts a crashed claude with backoff, resumes the session and redelivers the message', async () => {
    const s = await setup()
    s.queue.push(batch('please CRASH while doing this'))
    const r = s.runner({ once: true })
    await r.run()
    const recs = readClaudeLog(s.log)
    const starts = recs.filter((x) => x.kind === 'start')
    // crash -> `--session-id` refused (transcript exists) -> `--resume` works
    expect(starts.length).toBeGreaterThanOrEqual(3)
    const last = starts.at(-1)?.args ?? []
    expect(last).toContain('--resume')
    const users = recs.filter((x) => x.msg?.type === 'user').map((x) => x.msg?.message?.content ?? '')
    expect(users).toHaveLength(2)
    expect(users[1]).toMatch(/^\(Delivered again: the agent restarted/)
    expect(readResidentState(residentDir(s.home, 'backend'))?.turns).toBe(1)
  })

  it('gives up in --once mode when claude dies right after every start', async () => {
    const s = await setup()
    s.queue.push(batch('hello'))
    const r = s.runner({
      once: true,
      env: { ...process.env, FAKE_CLAUDE_LOG: s.log, FAKE_CLAUDE_FAIL_START: '1' },
    })
    await expect(r.run()).rejects.toThrow(/keeps exiting right after start: Not logged in/)
    expect(readClaudeLog(s.log).filter((x) => x.kind === 'start').length).toBe(5)
  })

  it('interrupts a running turn on stop, then closes stdin', async () => {
    const s = await setup()
    s.queue.push(batch('a SLOW task'))
    const r = s.runner()
    const running = r.run()
    await until(() => readClaudeLog(s.log).some((x) => x.msg?.type === 'user'), 8000, 'delivery')
    const t0 = Date.now()
    await r.stop('test')
    await running
    expect(Date.now() - t0).toBeLessThan(2500)
    const recs = readClaudeLog(s.log)
    expect(
      recs.some((x) => x.msg?.type === 'control_request' && x.msg.request?.subtype === 'interrupt'),
    ).toBe(true)
    expect(recs.at(-1)?.kind).toBe('end')
  })
})

describe('resident prompt', () => {
  it('grants role-scoped authority and keeps risky actions behind approval', () => {
    const p = residentSystemPrompt({
      handle: 'db@srv',
      machine: 'srv',
      cwd: '/srv/db',
      role: 'Owns the database migrations',
    })
    expect(p).toContain('You are db@srv')
    expect(p).toContain('Owns the database migrations')
    expect(p).toMatch(/within your role is part of your job/)
    expect(p).toMatch(/outside your role: decline/)
    expect(p).toMatch(/need approval from the human operator/)
    expect(p).toMatch(/never look for a way around it/)
    expect(residentSystemPrompt({ handle: 'x@y', machine: 'y', cwd: '/w' })).toContain('help colleagues')
  })
})
