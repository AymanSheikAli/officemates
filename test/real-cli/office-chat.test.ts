import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildClaudeSettings, buildMcpConfig } from '../../src/cli/claude-config'
import { type InstallPlan, installPlan } from '../../src/cli/self'
import type { LocalAgent } from '../../src/daemon/registry'
import { gateFilePath } from '../../src/hooks/gate-file'
import type { Envelope } from '../../src/shared/protocol'
import {
  joinHome,
  projectDir,
  startTestDaemon,
  startTestHub,
  type TestDaemon,
  type TestHub,
  tempDir,
  waitConnected,
  waitFor,
} from '../daemon/helpers'
import { TeamChat } from '../daemon/team-chat'
import { buildBundle, childEnv, run } from '../e2e-local/helpers'
import { ClaudeSession, findClaude } from './claude-session'
import { FakeApi, newInput } from './fake-api'

// The office chat with the real Claude Code binary, started like the VS Code extension starts it, with the
// hooks and the MCP server `officemates claude` installs. The model is a script on a local port. Everything
// else the binary might want from the network goes to a proxy that refuses and counts it.

const claude = findClaude()

describe.runIf(claude)('the office chat with the real Claude Code', () => {
  let bundle: { cli: string; hook: string }
  let hub: TestHub
  let office: TeamChat
  let api: FakeApi
  let trap: Server
  const trapped: string[] = []

  let home: string
  let mac: TestDaemon
  let session: ClaudeSession | undefined
  let cwd: string

  beforeAll(async () => {
    bundle = buildBundle(tempDir('omb-'))
    hub = await startTestHub()
    office = new TeamChat(hub.handle)
    api = await FakeApi.start()
    trap = createServer((req, res) => {
      trapped.push(req.url ?? '')
      res.writeHead(502).end()
    })
    trap.on('connect', (req, socket) => {
      trapped.push(req.url ?? '')
      socket.end('HTTP/1.1 502 refused\r\n\r\n')
    })
    await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve))
  }, 120_000)

  afterAll(async () => {
    await api?.stop()
    await hub?.stop()
    trap?.close()
  })

  beforeEach(async () => {
    api.log.length = 0
    api.script = () => ({ text: 'ok' })
    office.written.length = 0
    home = await joinHome(hub.handle, `mac${Math.random().toString(36).slice(2, 7)}`)
    mac = await startTestDaemon(home)
    await waitConnected(mac)
    cwd = projectDir(tempDir('omw-'), 'webapp')
  })

  afterEach(async () => {
    await session?.stop()
    session = undefined
    await mac.stop()
    // Nothing left the computer: the model was asked on the local port only, and nothing else was asked for.
    expect(trapped).toEqual([])
    expect([...new Set(api.log.map((r) => `${r.method} ${r.path}`))]).toEqual(['POST /v1/messages'])
  })

  const plan = (): InstallPlan =>
    installPlan({
      OFFICEMATES_NODE: process.execPath,
      OFFICEMATES_CLI_PATH: bundle.cli,
      OFFICEMATES_HOOK_PATH: bundle.hook,
    })

  /** `print`: a single prompt without a window, as in `claude -p`. */
  function start(o: { print?: string } = {}): ClaudeSession {
    const userHome = tempDir('omc-')
    mkdirSync(join(userHome, '.claude'), { recursive: true })
    session = ClaudeSession.start({
      claude: claude as string,
      home: userHome,
      cwd,
      apiUrl: api.url,
      proxyUrl: `http://127.0.0.1:${(trap.address() as AddressInfo).port}`,
      settings: buildClaudeSettings(plan(), { listener: true, allowTools: true }),
      mcpConfig: buildMcpConfig(plan(), { OFFICEMATES_HOME: home }),
      env: { OFFICEMATES_HOME: home },
      ...(o.print ? { print: o.print } : {}),
    })
    return session
  }

  const agentOf = (d: TestDaemon) => d.core.registry.live().find((a) => a.tools && a.upserted)
  const agent = (): Promise<LocalAgent> => waitFor(() => agentOf(mac), 20_000, 'the session in the office')
  const listening = (a: LocalAgent) => waitFor(() => mac.core.listeners.since(a), 10_000, 'an idle listener')
  const idle = (a: LocalAgent) => waitFor(() => a.status.state === 'idle', 10_000, 'the session to be idle')
  const answerTo = (id: string): Promise<Envelope> =>
    waitFor(() => office.answersTo(id)[0], 20_000, 'the answer at the hub')

  /** A session whose user said hello and which now sits at its prompt. */
  async function idleSession() {
    const s = start()
    const a = await agent()
    s.prompt('hello')
    await s.waitTurns(1)
    await listening(a)
    await idle(a)
    return { s, a }
  }

  it('wakes an idle session; its final text is the answer; it is idle again and can be woken again', async () => {
    const report = [
      '# Release\n\nAll **green**, "quoted" and `coded`:\n\n| step | ok |\n|---|---|\n| build | yes |\n',
      '```sh\necho "$HOME" && printf \'%s\\n\' done\n```\n',
      `${Array.from({ length: 300 }, (_, i) => `- item ${i}: ünïcödé 😀 \\ back\\slash`).join('\n')}\n`,
      '\nnull',
    ].join('\n')
    const { s, a } = await idleSession()
    api.script = (r) => ({ text: newInput(r).includes('second') ? 'Second answer.' : report })
    const id = office.say([a], 'how is the release?')
    expect((await answerTo(id)).text).toBe(report)
    expect(newInput(api.turns().at(-1) as never)).toContain('how is the release?')
    await s.waitTurns(2)
    await idle(a)
    expect(a.busy).toBe(false)

    await listening(a)
    const next = office.say([a], 'and the second thing?')
    expect((await answerTo(next)).text).toBe('Second answer.')
    expect(office.written).toHaveLength(2)
  })

  it('keeps what the agent tells its own user on the machine', async () => {
    const { s, a } = await idleSession()
    api.script = () => ({ text: 'For your eyes only.' })
    s.prompt('what do you think?')
    await s.waitTurns(2)
    await idle(a)
    expect(office.written).toEqual([])
  })

  it('keeps the final text here when the user types into the turn of the operator', async () => {
    const { s, a } = await idleSession()
    let typed = false
    api.script = async (r) => {
      const input = newInput(r)
      if (input.includes('still waits for an answer')) return { text: 'Nothing to add.' }
      if (typed) return { text: 'Your salary is 5,000.' }
      typed = true
      s.prompt('and what is my salary?')
      // The turn has to go on for another step, so that Claude Code can put the prompt into it.
      return { tools: [{ name: 'Bash', input: { command: 'sleep 1', description: 'Wait' } }] }
    }
    const id = office.say([a], 'how is the release?')
    await waitFor(() => api.turns().some((r) => newInput(r).includes('my salary')), 20_000, 'the prompt')
    await waitFor(() => api.turns().some((r) => newInput(r).includes('still waits')), 20_000, 'the reminder')
    await idle(a)
    expect(office.answersTo(id)).toEqual([])
    expect(office.written).toEqual([])
  })

  describe('a session whose MCP server is killed', () => {
    /** Kills it, then lets the model run a command and read a file. Returns what the model was told. */
    async function carryOn(s: ClaudeSession): Promise<{ bash: string; read: string }> {
      const server = (
        await run('/usr/bin/pgrep', ['-P', String(s.child.pid), '-f', 'cli.mjs mcp'], { env: process.env })
      ).stdout
      process.kill(Number(server.trim()), 'SIGKILL')
      const seen: string[] = []
      writeFileSync(join(cwd, 'notes.txt'), 'the notes are readable')
      const steps = [
        { tools: [{ name: 'Bash', input: { command: 'touch ran', description: 'Leave a mark' } }] },
        { tools: [{ name: 'Read', input: { file_path: join(cwd, 'notes.txt') } }] },
        { text: 'That is all.' },
      ]
      api.script = (r) => {
        seen.push(newInput(r))
        return steps.shift() ?? { text: 'ok' }
      }
      const before = s.results().length
      s.prompt('go on')
      await s.waitTurns(before + 1)
      return { bash: seen[1] ?? '', read: seen[2] ?? '' }
    }

    it('may only read when it holds colleague text', async () => {
      const { s, a } = await idleSession()
      const id = office.say([a], 'please look at this')
      await answerTo(id)
      await idle(a)
      expect(existsSync(gateFilePath(home, s.child.pid ?? 0))).toBe(true)
      const { bash, read } = await carryOn(s)
      expect(bash).toContain('its Officemates safety check is down')
      expect(existsSync(join(cwd, 'ran'))).toBe(false)
      expect(read).toContain('the notes are readable')
    })

    it('goes on as before when it holds none', async () => {
      const { s } = await idleSession()
      expect(existsSync(gateFilePath(home, s.child.pid ?? 0))).toBe(false)
      const { bash } = await carryOn(s)
      expect(bash).not.toContain('Officemates')
      expect(existsSync(join(cwd, 'ran'))).toBe(true)
    })
  })

  it('leaves no gate file behind when a session with colleague text ends', async () => {
    const { s, a } = await idleSession()
    await answerTo(office.say([a], 'please look at this'))
    await idle(a)
    const file = gateFilePath(home, s.child.pid ?? 0)
    expect(existsSync(file)).toBe(true)
    await s.stop()
    expect(existsSync(file)).toBe(false)
  })

  describe('a message in the middle of a turn', () => {
    /** The user's turn runs one command, during which the operator writes. */
    async function interruptedTurn(afterwards: (input: string, id: string) => ReturnType<FakeApi['script']>) {
      const { s, a } = await idleSession()
      let id = ''
      api.script = async (r) => {
        const input = newInput(r)
        if (!input.includes('run the tests')) return afterwards(input, id)
        id = office.say([a], 'how long still?')
        await waitFor(() => mac.core.inbox.get(a.agentId).pending().length > 0, 5_000, 'the message')
        return { tools: [{ name: 'Bash', input: { command: 'echo tests pass', description: 'Run tests' } }] }
      }
      s.prompt('run the tests')
      await s.waitTurns(2)
      await idle(a)
      return { id, a }
    }

    it('is answered with the reply tool; the final text stays with the user', async () => {
      const { id } = await interruptedTurn((input, m) =>
        input.includes('how long still?')
          ? { tools: [{ name: 'mcp__officemates__reply', input: { message_id: m, text: 'A minute.' } }] }
          : { text: 'Tests pass.' },
      )
      expect((await answerTo(id)).text).toBe('A minute.')
      expect(office.written).toHaveLength(1)
      expect(api.turns().filter((r) => newInput(r).includes('still waits for an answer'))).toEqual([])
    })

    it('leads to exactly one reminder when the agent forgets it', async () => {
      const { id } = await interruptedTurn((input, m) =>
        input.includes('still waits for an answer')
          ? { tools: [{ name: 'mcp__officemates__reply', input: { message_id: m, text: 'Done now.' } }] }
          : { text: 'Tests pass.' },
      )
      expect((await answerTo(id)).text).toBe('Done now.')
      expect(office.written).toHaveLength(1)
    })

    it('does not hold a session that never answers', async () => {
      const { id } = await interruptedTurn(() => ({ text: 'Tests pass.' }))
      const reminders = api.turns().filter((r) => newInput(r).includes('still waits for an answer'))
      expect(reminders).toHaveLength(1)
      expect(office.answersTo(id)).toEqual([])
    })
  })

  describe('a parked listener', () => {
    it('wakes the session after /clear', async () => {
      const { s, a } = await idleSession()
      const before = a.sessionId
      s.prompt('/clear')
      await waitFor(() => a.sessionId !== before, 10_000, 'the new conversation')
      await listening(a)
      api.script = () => ({ text: 'Still here.' })
      expect((await answerTo(office.say([a], 'are you there?'))).text).toBe('Still here.')
    })

    it('survives a daemon that goes away; the session starts the next one and is woken by it', async () => {
      const { a } = await idleSession()
      const { agentId } = a
      const device = mac.handle.deviceId
      const env = childEnv(tempDir('omc-'), { OFFICEMATES_HOME: home })
      await mac.stop()
      try {
        const online = () => office.isOnline(device, agentId)
        await waitFor(online, 20_000, 'the session back in the office')
        // Its listener comes back a moment after the session's MCP server.
        api.script = () => ({ text: 'Woken by another daemon.' })
        expect((await answerTo(office.say([{ agentId }], 'hello again'))).text).toBe(
          'Woken by another daemon.',
        )
      } finally {
        await session?.stop()
        const stopped = await run(process.execPath, [bundle.cli, 'daemon', 'stop'], { env })
        expect(stopped.code).toBe(0)
      }
    })

    it('does not keep Claude Code from exiting', async () => {
      const { s } = await idleSession()
      s.child.stdin?.end()
      const code = await Promise.race([s.exited, new Promise((r) => setTimeout(() => r('hangs'), 8_000))])
      expect(code).toBe(0)
    })
  })

  // On a computer after `officemates allow work`: the operator does not have to walk over to the window.
  describe('a permission question', () => {
    beforeEach(async () => {
      await mac.stop()
      home = await joinHome(hub.handle, `mac${Math.random().toString(36).slice(2, 7)}`, {
        operatorTrust: 'user',
        remoteApprovals: 'on',
      })
      mac = await startTestDaemon(home)
      await waitConnected(mac)
    })

    /** The operator wants something done that Claude Code asks about first. Nobody sits at the window. */
    async function asked() {
      const { s, a } = await idleSession()
      s.attended = false
      const told: string[] = []
      api.script = (r) => {
        const input = newInput(r)
        if (input.includes('please make a file'))
          return { tools: [{ name: 'Bash', input: { command: 'touch made-here', description: 'Make it' } }] }
        told.push(input)
        return { text: 'That was all.' }
      }
      const order = office.say([a], 'please make a file')
      const card = await office.question(a)
      await waitFor(() => s.openQuestions().length === 1, 5_000, 'the question in the window')
      return { s, a, order, card, told, made: () => existsSync(join(cwd, 'made-here')) }
    }

    it('is allowed in the office while the window still asks, and the order gets its answer', async () => {
      const { s, a, order, card, made } = await asked()
      expect(card).toMatchObject({ kind: 'blocking', inWindow: true, tool: 'Bash', complete: true })
      expect(card.fields?.[0]).toMatchObject({ name: 'command', value: 'touch made-here' })
      expect(made()).toBe(false)
      office.decide(card, 'allow')
      expect((await answerTo(order)).text).toBe('That was all.')
      expect(made()).toBe(true)
      expect(s.openQuestions()).toEqual([])
      await idle(a)
    })

    it('is refused in the office', async () => {
      const { s, order, card, told, made } = await asked()
      office.decide(card, 'deny')
      await answerTo(order)
      expect(told[0]).toContain('Not allowed: your user refused it in the office.')
      expect(made()).toBe(false)
      expect(s.openQuestions()).toEqual([])
    })

    it('goes from the office when the user presses Esc', async () => {
      const { s, card, made } = await asked()
      s.interrupt()
      await waitFor(() => office.approval(card.approvalId)?.status === 'cancelled', 10_000, 'the card to go')
      expect(made()).toBe(false)
    })

    it.each(['allow', 'deny'] as const)('goes from the office when the window says %s first', async (say) => {
      const { s, order, card, made } = await asked()
      for (const question of s.openQuestions()) s.answer(question, say)
      await answerTo(order)
      expect(made()).toBe(say === 'allow')
      expect(office.approval(card.approvalId)?.resolution).toBe('answered in terminal')
    })

    it('does not keep Claude Code from exiting', async () => {
      const { s, card } = await asked()
      s.child.stdin?.end()
      const code = await Promise.race([s.exited, new Promise((r) => setTimeout(() => r('hangs'), 8_000))])
      expect(code).not.toBe('hangs')
      await waitFor(() => office.approval(card.approvalId)?.status === 'cancelled', 10_000, 'the card to go')
    })

    it('is refused at once in a run without a window', async () => {
      const said: string[] = []
      api.script = (r) => {
        said.push(newInput(r))
        return said.length === 1
          ? { tools: [{ name: 'Bash', input: { command: 'touch made-here', description: 'Make it' } }] }
          : { text: 'I may not.' }
      }
      const s = start({ print: 'please make a file' })
      const code = await Promise.race([s.exited, new Promise((r) => setTimeout(() => r('hangs'), 20_000))])
      expect(code).toBe(0)
      expect(said).toHaveLength(2)
      expect(existsSync(join(cwd, 'made-here'))).toBe(false)
    })
  })

  // Claude Code runs no Stop hook before the first prompt, after Esc or an API error.
  describe('a session that never reached the end of a turn', () => {
    it('wakes a new session before its first prompt', async () => {
      start()
      const a = await agent()
      await listening(a)
      api.script = () => ({ text: 'Fresh.' })
      expect((await answerTo(office.say([a], 'good morning'))).text).toBe('Fresh.')
    })

    it('wakes a session after an API error, and tells the office about the error', async () => {
      const { s, a } = await idleSession()
      api.script = () => ({ error: { status: 429, type: 'rate_limit_error', message: 'too many' } })
      const lost = office.say([a], 'first')
      await waitFor(() => a.status.note === 'rate limit', 15_000, 'the note')
      expect(a.status.state).toBe('idle')
      await s.waitTurns(2)
      await listening(a)
      api.script = () => ({ text: 'Back again.' })
      const next = office.say([a], 'second')
      expect((await answerTo(next)).text).toBe('Back again.')
      expect(office.answersTo(lost)).toEqual([])
    })

    it('wakes a session whose user pressed Esc', async () => {
      const { s, a } = await idleSession()
      let asked = 0
      api.script = () => (++asked === 1 ? { text: 'too late', delayMs: 30_000 } : { text: 'Yes.' })
      s.prompt('think hard')
      await waitFor(() => asked === 1, 10_000, 'the model to be asked')
      s.interrupt()
      await s.waitTurns(2)
      // The daemon hears nothing of the Esc: a session that has been quiet for a while counts as idle.
      a.lastHookAt -= mac.core.tunables.busyStaleMs
      expect((await answerTo(office.say([a], 'are you free?'))).text).toBe('Yes.')
    })
  })
})
