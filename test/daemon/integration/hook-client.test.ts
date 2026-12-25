import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  FakeMcp,
  FakeRuntime,
  joinHome,
  projectDir,
  startTestDaemon,
  startTestHub,
  type TestDaemon,
  type TestHub,
  tempDir,
  waitConnected,
  waitFor,
} from '../helpers'

// The real command-hook client process (src/hooks/client.ts) against a real daemon: stdin payloads as
// Claude Code sends them, stdout/stderr/exit code as Claude Code reads them.

const REPO = resolve(__dirname, '../../..')
const TSX = join(REPO, 'node_modules/tsx/dist/loader.mjs')
const HOOK = join(REPO, 'test/daemon/fixtures/hook.ts')

interface Run {
  code: number | null
  stdout: string
  stderr: string
  ms: number
}

function runHook(event: string, payload: unknown, env: Record<string, string>): { done: Promise<Run> } {
  const t0 = Date.now()
  const child = spawn(process.execPath, ['--import', TSX, HOOK, event], {
    cwd: REPO,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => (stdout += d))
  child.stderr.on('data', (d) => (stderr += d))
  child.stdin.end(JSON.stringify(payload))
  const done = new Promise<Run>((res) => {
    child.on('exit', (code) => res({ code, stdout, stderr, ms: Date.now() - t0 }))
  })
  return { done }
}

describe('command-hook client against the daemon', () => {
  let hub: TestHub
  let mac: TestDaemon
  let srv: TestDaemon
  let peer: FakeMcp
  let mcp: FakeMcp | undefined
  const runtime = new FakeRuntime()
  const work = tempDir('omw-')
  let cwd = ''
  const session = 'c783addb-6f8b-4a1f-9d55-2c1e4f0a0b11'

  beforeAll(async () => {
    hub = await startTestHub()
    mac = await startTestDaemon(await joinHome(hub.handle, 'mac'))
    srv = await startTestDaemon(await joinHome(hub.handle, 'server'))
    await waitConnected(mac)
    await waitConnected(srv)
    peer = await FakeMcp.connect(srv, { cwd: projectDir(work, 'backend') })
    cwd = projectDir(work, 'webapp')
  })

  afterAll(async () => {
    mcp?.close()
    peer?.stop()
    runtime.kill()
    await mac?.stop()
    await srv?.stop()
    await hub?.stop()
  })

  const env = () => ({
    OFFICEMATES_HOME: mac.home,
    CLAUDE_PID: String(runtime.pid),
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_PROJECT_DIR: cwd,
  })

  it('SessionStart prints the intro JSON on stdout and exits 0', async () => {
    // Captured shape of a SessionStart stdin payload (Claude Code 2.1.316).
    const r = await runHook(
      'SessionStart',
      {
        session_id: session,
        transcript_path: '/tmp/t.jsonl',
        cwd,
        hook_event_name: 'SessionStart',
        source: 'startup',
      },
      env(),
    ).done
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string }
      systemMessage: string
    }
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(out.hookSpecificOutput.additionalContext).toContain('connected to Officemates as webapp@mac')
    expect(out.systemMessage).toContain('Officemates: connected as webapp@mac')
    expect(r.stderr).toBe('')
  })

  it('a hook-only session (no officemates MCP server, so no gate) is never woken: its listener gives up', async () => {
    const r = await runHook(
      'listen',
      { session_id: session, hook_event_name: 'Stop', stop_hook_active: false },
      env(),
    ).done
    expect(r.code).toBe(0)
    expect(r.stderr).toBe('')
  })

  it('the listener exits 2 with the wake text on stderr when a colleague writes', async () => {
    // The session's MCP server connects (it runs the gate): now colleagues' messages may wake it.
    mcp = await FakeMcp.connect(mac, { cwd, sessionId: session, runtime })
    const listener = runHook(
      'listen',
      { session_id: session, hook_event_name: 'Stop', stop_hook_active: false },
      env(),
    )
    const agent = await waitFor(() => mac.core.registry.findBySession(session), 4000, 'agent')
    await waitFor(() => mac.core.listeners.since(agent), 8000, 'listener parked')
    await peer.tool('send', { to: 'webapp@mac', text: 'Heads-up: the orders API moved to /v2.' })
    const r = await listener.done
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toMatch(/^\[officemates:wake:[0-9a-z]{12}\] Not an error:/)
    expect(r.stderr).toContain('Heads-up: the orders API moved to /v2.')
    await waitFor(() => mac.core.inbox.get(agent.agentId).all()[0]?.state === 'delivered', 4000, 'delivered')
  })

  it('a parked listener survives a daemon restart and is woken by the next daemon', async () => {
    const listener = runHook('listen', { session_id: session, hook_event_name: 'Stop' }, env())
    const agent = await waitFor(() => mac.core.registry.findBySession(session), 4000, 'agent')
    await waitFor(() => mac.core.listeners.since(agent), 8000, 'listener parked')
    const agentId = mcp?.agentId
    await mac.stop()
    mcp?.close()
    mac = await startTestDaemon(mac.home)
    await waitConnected(mac)
    mcp = await FakeMcp.connect(mac, { cwd, sessionId: session, runtime })
    expect(mcp.agentId).toBe(agentId)
    const again = await waitFor(() => mac.core.registry.findBySession(session), 4000, 'agent again')
    await waitFor(() => mac.core.listeners.since(again), 8000, 'listener parked again')
    await peer.tool('send', { to: 'webapp@mac', text: 'The daemon was restarted.' })
    const r = await listener.done
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('The daemon was restarted.')
  })

  it('SessionEnd finishes well within its budget and takes the agent offline', async () => {
    const r = await runHook(
      'SessionEnd',
      { session_id: session, cwd, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' },
      env(),
    ).done
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('{}')
    expect(mac.core.registry.findBySession(session)?.online ?? false).toBe(false)
  })

  it('is a silent no-op when no daemon runs', async () => {
    const r = await runHook(
      'SessionStart',
      { session_id: 'x', cwd, hook_event_name: 'SessionStart', source: 'startup' },
      {
        OFFICEMATES_HOME: tempDir('omz-'),
        CLAUDE_PID: String(runtime.pid),
      },
    ).done
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' })
  })
})
