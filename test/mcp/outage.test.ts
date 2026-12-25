import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildClaudeHooks, type CommandHandler } from '../../src/cli/claude-hooks'
import { gateFilePath } from '../../src/hooks/gate-file'
import { sleep } from './fake-daemon'
import { ROOT, type Started, startServer, stopServers, text, withDaemon } from './stdio-server'

// A daemon that hangs or goes away, and an MCP server that is killed: the user's session must not be held up, a
// session with colleague text must not lose its gate, and the operator must still get the answer.

afterEach(stopServers)

const never = () => new Promise<never>(() => {})
const session_id = 'sess-1'

function hooksOf(s: Started) {
  return async (event: string, payload: Record<string, unknown> = {}) => {
    const started = Date.now()
    const res = await s.client.callTool({
      name: '_hook',
      arguments: { hook_event_name: event, session_id, prompt_id: 'p1', ...payload },
    })
    return { out: text(res), ms: Date.now() - started }
  }
}

const bash = { tool_name: 'Bash', tool_use_id: 't1', tool_input: '{"command":"npm test"}' }

/** Runs the guard hook like Claude Code does: as a child of the process that also started the MCP server. */
function guard(home: string, payload: Record<string, unknown> = {}): Promise<{ code: number; out: string }> {
  const handler = buildClaudeHooks({
    mcpServer: 'officemates',
    hookCommand: (event) => ({
      command: process.execPath,
      args: ['--import', 'tsx', join(ROOT, 'src/cli/main.ts'), 'hook', event],
    }),
    listener: false,
  }).PreToolUse?.[0]?.hooks[1] as CommandHandler
  return new Promise((resolve) => {
    const child = spawn(handler.command, handler.args, {
      cwd: ROOT,
      env: { ...process.env, OFFICEMATES_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let out = ''
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString()
    })
    child.stdin.on('error', () => {})
    child.stdin.end(
      JSON.stringify({ hook_event_name: 'PreToolUse', session_id, tool_name: 'Bash', ...payload }),
    )
    child.once('close', (code) => resolve({ code: code ?? -1, out }))
  })
}

describe('a daemon that hangs', () => {
  it('holds one hook up for a few seconds, the next ones not at all, and is used again once it answers', async () => {
    let hung = false
    const { home, daemon } = await withDaemon()
    const { hello, hook: serve } = daemon.handlers
    daemon.handlers.hello = (p, c) => (hung ? never() : hello?.(p, c))
    daemon.handlers.hook = (p, c) => (hung ? never() : serve?.(p, c))
    const hook = hooksOf(await startServer(home))
    await hook('UserPromptSubmit', { prompt: 'go' })
    hung = true
    const first = await hook('PostToolUse', bash)
    expect(first.out).toBe('{}')
    expect(first.ms).toBeLessThan(8_000)
    for (const event of ['PreToolUse', 'PostToolBatch', 'Stop'])
      expect((await hook(event, bash)).ms).toBeLessThan(500)
    hung = false
    await daemon.waitFor('agent.register', () => daemon.callsOf('agent.register').length >= 2, 20_000)
    await sleep(100)
    const before = daemon.callsOf('hook').length
    await hook('PreToolUse', bash)
    expect(daemon.callsOf('hook').length).toBe(before + 1)
  }, 40_000)

  it('releases a tool call that waits for a decision; a daemon that still answers may take its time', async () => {
    let hung = false
    const { home, daemon } = await withDaemon({
      hook: async (p) => {
        if (p.event !== 'PreToolUse') return { exitCode: 0, stdout: '{}' }
        if (hung) return never()
        await sleep(6_000)
        return { exitCode: 0, stdout: '{"decided":true}' }
      },
    })
    const hello = daemon.handlers.hello
    daemon.handlers.hello = (p, c) => (hung ? never() : hello?.(p, c))
    const hook = hooksOf(await startServer(home))
    expect((await hook('PreToolUse', bash)).out).toBe('{"decided":true}')
    hung = true
    const released = await hook('PreToolUse', bash)
    expect(released.out).toBe('{}')
    expect(released.ms).toBeLessThan(12_000)
  }, 40_000)
})

describe('a question that is open in the window of the session', () => {
  let hung = false
  const question = { name: '_hook', arguments: { hook_event_name: 'PermissionRequest', session_id, ...bash } }

  async function asked() {
    hung = false
    const { home, daemon } = await withDaemon({
      hook: (p) => (p.event === 'PermissionRequest' ? never() : { exitCode: 0, stdout: '{}' }),
    })
    const hello = daemon.handlers.hello
    daemon.handlers.hello = (p, c) => (hung ? never() : hello?.(p, c))
    const s = await startServer(home)
    await hooksOf(s)('UserPromptSubmit', { prompt: 'x' })
    const before = daemon.connections
    const esc = new AbortController()
    const answer = s.client
      .callTool(question, { signal: esc.signal, timeout: 60_000 })
      .then(text, () => 'given up')
    await daemon.waitFor('hook', (c) => c.params.event === 'PermissionRequest')
    expect(daemon.connections).toBe(before + 1)
    return { s, daemon, before, esc, answer }
  }

  it('lets the other hooks through, and the daemon hears when Claude Code gives up on it', async () => {
    const { s, daemon, before, esc, answer } = await asked()
    expect((await hooksOf(s)('PostToolUse', bash)).ms).toBeLessThan(500)
    expect(daemon.connections).toBe(before + 1)
    esc.abort()
    expect(await answer).toBe('given up')
    for (let i = 0; i < 100 && daemon.connections > before; i++) await sleep(20)
    expect(daemon.connections).toBe(before)
  })

  it('is left to the window when the daemon hangs', async () => {
    const { answer } = await asked()
    const started = Date.now()
    hung = true
    expect(await answer).toBe('{}')
    expect(Date.now() - started).toBeLessThan(12_000)
  }, 20_000)
})

describe('a turn that ends while the daemon is away', () => {
  it('is reported once it is back, before anything newer', async () => {
    const { home, daemon } = await withDaemon()
    const hook = hooksOf(await startServer(home))
    await hook('UserPromptSubmit', { prompt: 'x' })
    await daemon.stop()
    await hook('Stop', { last_assistant_message: 'from a subagent', agent_id: 'sub1' })
    await hook('Stop', { last_assistant_message: 'It is out.' })
    await daemon.start()
    const late = await daemon.waitFor('hook', (c) => c.params.late === true, 20_000)
    expect(late.params).toMatchObject({
      event: 'Stop',
      payload: { prompt_id: 'p1', last_assistant_message: 'It is out.' },
    })
    await hook('UserPromptSubmit', { prompt_id: 'p2', prompt: 'y' })
    const events = daemon.callsOf('hook').map((c) => c.params.event)
    expect(events).toEqual(['UserPromptSubmit', 'Stop', 'UserPromptSubmit'])
  }, 30_000)
})

describe('the guard', () => {
  const colleagueText = (p: Record<string, unknown>) => ({
    exitCode: 0,
    stdout: '{}',
    turn: {
      promptId: (p.payload as { prompt_id: string }).prompt_id,
      peerInfluenced: false,
      colleagueText: true,
    },
  })
  const file = (home: string) => gateFilePath(home, process.pid)

  it('blocks everything but reads when the server of a session with colleague text was killed', async () => {
    const { home } = await withDaemon({ hook: colleagueText })
    const s = await startServer(home)
    await hooksOf(s)('UserPromptSubmit', { prompt: 'x' })
    expect(existsSync(file(home))).toBe(true)
    expect(await guard(home)).toEqual({ code: 0, out: '' })
    process.kill(s.transport.pid ?? 0, 'SIGKILL')
    await sleep(200)
    const refused = await guard(home)
    expect(refused.code).toBe(0)
    expect(refused.out).toContain('"permissionDecision":"deny"')
    expect(refused.out).toContain('the officemates MCP server of this session is not running')
    expect(await guard(home, { tool_name: 'Read' })).toEqual({ code: 0, out: '' })
    // After /clear the words of the colleague are gone.
    expect(await guard(home, { session_id: 'another' })).toEqual({ code: 0, out: '' })

    // The user reconnects the server: it takes the conversation over as it was.
    const next = await startServer(home)
    await hooksOf(next)('PostToolBatch')
    expect(await guard(home)).toEqual({ code: 0, out: '' })
  }, 40_000)

  it('blocks when the daemon is gone for long', async () => {
    const { home, daemon } = await withDaemon({ hook: colleagueText })
    await hooksOf(await startServer(home))('UserPromptSubmit', { prompt: 'x' })
    await daemon.stop()
    await sleep(10_000)
    const refused = await guard(home)
    expect(refused.out).toContain('the local Officemates daemon is not answering')
  }, 40_000)

  it('has nothing to look at in a session without colleague text, or after /clear', async () => {
    let turn = {}
    const { home } = await withDaemon({ hook: () => ({ exitCode: 0, stdout: '{}', ...turn }) })
    const hook = hooksOf(await startServer(home))
    await hook('UserPromptSubmit', { prompt: 'x' })
    expect(existsSync(file(home))).toBe(false)
    turn = { turn: { promptId: 'p1', peerInfluenced: false, colleagueText: true } }
    await hook('PostToolBatch')
    expect(existsSync(file(home))).toBe(true)
    turn = {}
    await hook('UserPromptSubmit', { session_id: 'after-clear', prompt: 'x' })
    expect(existsSync(file(home))).toBe(false)
  }, 30_000)
})
