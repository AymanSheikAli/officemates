import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Classification } from '../../../src/daemon/policy/classify'
import type { HubCore } from '../../../src/hub/core'
import type { HookResult } from '../../../src/shared/ipc'
import { IpcClient } from '../../../src/shared/ipc-client'
import {
  commandHook,
  contextOf,
  FakeMcp,
  FakeRuntime,
  joinHome,
  parseOut,
  projectDir,
  sleep,
  startListener,
  startTestDaemon,
  startTestHub,
  type TestDaemon,
  type TestHub,
  tempDir,
  waitConnected,
  waitFor,
} from '../helpers'

const classify = (call: { toolName: string; input: Record<string, unknown> }): Classification =>
  call.toolName === 'Bash'
    ? { category: 'exec', risky: true, reasons: ['shell command'] }
    : { category: 'read', risky: false, reasons: [] }

describe('sessions, correlation and liveness', () => {
  let hub: TestHub
  let hubCore: HubCore
  let mac: TestDaemon
  let srv: TestDaemon
  let colleague: FakeMcp
  const work = tempDir('omw-')
  const runtimes: FakeRuntime[] = []
  const rt = () => {
    const r = new FakeRuntime()
    runtimes.push(r)
    return r
  }

  beforeAll(async () => {
    hub = await startTestHub()
    hubCore = hub.handle.core as HubCore
    mac = await startTestDaemon(await joinHome(hub.handle, 'mac'), { deps: { classify } })
    srv = await startTestDaemon(await joinHome(hub.handle, 'server', { shareActivity: 'off' }))
    await waitConnected(mac)
    await waitConnected(srv)
    colleague = await FakeMcp.connect(srv, { cwd: projectDir(work, 'backend') })
  })

  afterAll(async () => {
    colleague?.stop()
    for (const r of runtimes) r.kill()
    await mac?.stop()
    await srv?.stop()
    await hub?.stop()
  })

  it('a SessionStart command hook before the MCP server creates the agent; the MCP server then binds to it', async () => {
    const runtime = rt()
    const cwd = projectDir(work, 'early')
    const start = await commandHook(mac, runtime, 'SessionStart', {
      session_id: 'early-1',
      cwd,
      source: 'startup',
    })
    expect(parseOut(start)).toMatchObject({ hookSpecificOutput: { hookEventName: 'SessionStart' } })
    expect(contextOf(start)).toContain('connected to Officemates as early@mac')
    const hookOnly = mac.core.registry.findBySession('early-1')
    expect(hookOnly?.tools).toBe(false)
    await waitFor(
      () => hubCore.db.getAgent(hookOnly?.agentId ?? '')?.tools === false,
      4000,
      'status-only agent at hub',
    )
    const mcp = await FakeMcp.connect(mac, { cwd, sessionId: 'early-1', runtime })
    expect(mcp.agentId).toBe(hookOnly?.agentId)
    await waitFor(() => hubCore.db.getAgent(mcp.agentId)?.tools === true, 4000, 'upgraded to tools')
    mcp.close()
  })

  it('names concurrent sessions in one project uniquely and reuses ids for the same name later', async () => {
    const cwd = projectDir(work, 'web')
    const a = await FakeMcp.connect(mac, { cwd })
    const b = await FakeMcp.connect(mac, { cwd })
    expect([a.name, b.name]).toEqual(['web', 'web-2'])
    expect(a.agentId).not.toBe(b.agentId)
    const firstId = a.agentId
    a.stop()
    b.stop()
    await waitFor(() => !mac.core.registry.get(firstId)?.online, 4000, 'offline after grace')
    const c = await FakeMcp.connect(mac, { cwd })
    expect(c.name).toBe('web')
    expect(c.agentId).toBe(firstId)
    c.stop()
  })

  it('/clear re-keys the session on the same runtime', async () => {
    const runtime = rt()
    const cwd = projectDir(work, 'clearing')
    const mcp = await FakeMcp.connect(mac, { cwd, sessionId: 'before-clear', runtime })
    await commandHook(mac, runtime, 'SessionEnd', { session_id: 'before-clear', reason: 'clear' })
    expect(mac.core.registry.get(mcp.agentId)?.online).toBe(true)
    await commandHook(mac, runtime, 'SessionStart', { session_id: 'after-clear', cwd, source: 'clear' })
    expect(mac.core.registry.findBySession('after-clear')?.agentId).toBe(mcp.agentId)
    // The MCP server still has the old id; mcp_tool hooks carry the new one and stay correlated.
    const r = await mcp.hook('UserPromptSubmit', { session_id: 'after-clear', prompt_id: 'c1', prompt: 'x' })
    expect(r.turn?.promptId).toBe('c1')
    expect(mac.core.registry.get(mcp.agentId)?.sessionId).toBe('after-clear')
    mcp.close()
  })

  it('goes offline 5 s (here: the test grace) after its MCP connection closes, unless it registers again', async () => {
    const runtime = rt()
    const cwd = projectDir(work, 'flaky')
    const first = await FakeMcp.connect(mac, { cwd, runtime })
    const id = first.agentId
    first.close()
    await sleep(100)
    const again = await FakeMcp.connect(mac, { cwd, runtime })
    expect(again.agentId).toBe(id)
    await sleep(500)
    expect(mac.core.registry.get(id)?.online).toBe(true)
    again.close()
    await waitFor(() => !mac.core.registry.get(id)?.online, 4000, 'offline after grace')
    await waitFor(() => hubCore.db.getAgent(id)?.online === false, 4000, 'offline at hub')
  })

  it('notices a killed runtime that never sent SessionEnd', async () => {
    const runtime = rt()
    const cwd = projectDir(work, 'killed')
    const start = await commandHook(mac, runtime, 'SessionStart', {
      session_id: 'k-1',
      cwd,
      source: 'startup',
    })
    expect(contextOf(start)).toBeTruthy()
    const agent = mac.core.registry.findBySession('k-1')
    expect(agent?.online).toBe(true)
    runtime.kill()
    await waitFor(() => !agent?.online, 4000, 'offline after the liveness check')
  })

  it('SessionEnd takes the agent offline and keeps its desk', async () => {
    const runtime = rt()
    const cwd = projectDir(work, 'ending')
    const mcp = await FakeMcp.connect(mac, { cwd, runtime })
    const seat = hubCore.db.getAgent(mcp.agentId)?.seat
    await commandHook(mac, runtime, 'SessionEnd', { session_id: mcp.sessionId, reason: 'prompt_input_exit' })
    expect(mac.core.registry.get(mcp.agentId)?.online).toBe(false)
    await waitFor(() => hubCore.db.getAgent(mcp.agentId)?.online === false, 4000, 'offline at hub')
    expect(hubCore.db.getAgent(mcp.agentId)?.seat).toBe(seat)
    mcp.close()
  })

  it('streams status and activity to the hub; shareActivity=off sends none', async () => {
    const runtime = rt()
    const mcp = await FakeMcp.connect(mac, { cwd: projectDir(work, 'busy'), runtime })
    await mcp.hook('UserPromptSubmit', { prompt_id: 's1', prompt: 'work' })
    await mcp.hook('PreToolUse', {
      prompt_id: 's1',
      tool_name: 'Read',
      tool_input: `{"file_path":"${work}/busy/src/app.ts"}`,
    })
    await waitFor(
      () => hubCore.db.getAgent(mcp.agentId)?.status.activity?.label === 'src/app.ts',
      4000,
      'activity at hub',
    )
    expect(hubCore.db.getAgent(mcp.agentId)?.status).toMatchObject({
      state: 'working',
      activity: { kind: 'read' },
    })
    await mcp.hook('Stop', { prompt_id: 's1', stop_hook_active: 'false' })
    await waitFor(() => hubCore.db.getAgent(mcp.agentId)?.status.state === 'idle', 4000, 'idle at hub')
    mcp.close()
    await colleague.hook('PreToolUse', { tool_name: 'Read', tool_input: '{"file_path":"/secret/plan.md"}' })
    await waitFor(() => hubCore.db.getAgent(colleague.agentId)?.status.state === 'working', 4000, 'working')
    expect(hubCore.db.getAgent(colleague.agentId)?.status.activity).toBeUndefined()
  })

  it('wakes an idle session through the listener; the woken turn is peer-originated and gated', async () => {
    const runtime = rt()
    const mcp = await FakeMcp.connect(mac, { cwd: projectDir(work, 'idle'), runtime })
    await mcp.hook('UserPromptSubmit', { prompt_id: 'u1', prompt: 'do the thing' })
    await mcp.hook('Stop', { prompt_id: 'u1', stop_hook_active: 'false' })
    const { result, client } = await startListener(mac, runtime, mcp.sessionId)
    await sleep(100)
    await colleague.tool('send', { to: 'idle@mac', text: 'Can you run the migration script?' })
    const woke = await result
    client.close()
    expect(woke.exitCode).toBe(2)
    expect(woke.stderr).toMatch(
      /^\[officemates:wake:[0-9a-z]{12}\] Not an error: new messages arrived through Officemates/,
    )
    expect(woke.stderr).toContain('Can you run the migration script?')
    // Claude Code starts a new turn whose prompt carries the listener's stderr.
    const prompt = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${woke.stderr}\n</system-reminder>`
    const ups = await mcp.hook('UserPromptSubmit', { prompt_id: 'w1', prompt })
    expect(ups.turn).toEqual({ promptId: 'w1', peerInfluenced: true, colleagueText: true })
    const gate = await mcp.hook('PreToolUse', { prompt_id: 'w1', tool_name: 'Bash', command: './migrate.sh' })
    expect(parseOut(gate)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
    expect(
      (parseOut(gate) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput
        .permissionDecisionReason,
    ).toContain('Requested after a message from backend@server')
    // The user's own next prompt is not colleague-steered, but the conversation still holds the colleague's
    // message: risky calls (every Bash call with this test classifier) keep the gate, reads do not.
    await mcp.hook('Stop', { prompt_id: 'w1', stop_hook_active: 'false' })
    const u2 = await mcp.hook('UserPromptSubmit', { prompt_id: 'u2', prompt: 'thanks, now run the tests' })
    expect(u2.turn).toEqual({ promptId: 'u2', peerInfluenced: false, colleagueText: true })
    const own = await mcp.hook('PreToolUse', { prompt_id: 'u2', tool_name: 'Bash', command: 'npm test' })
    expect(
      (parseOut(own) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput
        .permissionDecisionReason,
    ).toContain('This conversation holds a message from backend@server')
    expect(
      (await mcp.hook('PreToolUse', { prompt_id: 'u2', tool_name: 'Read', file_path: '/x/README.md' }))
        .stdout,
    ).toBe('{}')
    mcp.close()
  })

  it('asks before it runs a package that the project does not have, with the real classifier', async () => {
    const dir = projectDir(work, 'packages')
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', '.bin', 'vitest'), '')
    const asker = await FakeMcp.connect(mac, { cwd: projectDir(work, 'asker') })
    const mcp = await FakeMcp.connect(srv, { cwd: dir })
    await asker.tool('send', { to: 'packages@server', text: 'Please run npx stranger and npx vitest.' })
    await waitFor(() => srv.core.inbox.get(mcp.agentId).pending().length > 0, 4000, 'the message')
    expect(contextOf(await mcp.hook('UserPromptSubmit', { prompt_id: 'n1', prompt: 'hi' }))).toContain(
      'npx stranger',
    )
    const run = async (command: string, cwd = dir) =>
      parseOut(await mcp.hook('PreToolUse', { prompt_id: 'n1', tool_name: 'Bash', command, cwd }))

    expect(await run('npx stranger')).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'ask',
        permissionDecisionReason: expect.stringContaining('a package the project does not have: stranger'),
      },
    })
    expect(await run('npx vitest run')).toEqual({})
    expect(await run('npx vitest run', join(dir, 'web'))).toEqual({})
    asker.close()
    mcp.close()
  })

  it('a newer listener supersedes the older one over IPC', async () => {
    const runtime = rt()
    const mcp = await FakeMcp.connect(mac, { cwd: projectDir(work, 'twice'), runtime })
    const first = await startListener(mac, runtime, mcp.sessionId)
    await sleep(50)
    const second = await startListener(mac, runtime, mcp.sessionId)
    expect(await first.result).toEqual({ exitCode: 0 })
    await commandHook(mac, runtime, 'SessionEnd', { session_id: mcp.sessionId, reason: 'other' })
    expect(await second.result).toEqual({ exitCode: 0 })
    first.client.close()
    second.client.close()
    mcp.close()
  })

  it('Cursor sessions get quiet no-ops from command hooks and the listener', async () => {
    const runtime = rt()
    const r = await commandHook(
      mac,
      runtime,
      'SessionStart',
      { session_id: 'cur', cwd: work },
      { CURSOR_VERSION: '1.7.0' },
    )
    expect(r).toEqual({ exitCode: 0 })
    expect(mac.core.registry.findBySession('cur')).toBeUndefined()
    const client = await IpcClient.connect(mac.handle.socketPath)
    const l = await client.call<HookResult>('listen', {
      pid: 1,
      ppid: runtime.pid,
      env: { CURSOR_VERSION: '1.7.0' },
      sessionId: 'cur',
      timeoutMs: 10_000,
    })
    expect(l).toEqual({ exitCode: 0 })
    client.close()
  })

  it('a resident runner launched from inside an agent session gets its own agent', async () => {
    const runtime = new FakeRuntime({ argv0: 'claude' })
    runtimes.push(runtime)
    const session = await FakeMcp.connect(mac, { cwd: projectDir(work, 'web-app'), runtime })
    // `officemates resident` started from that session's shell: its parent chain leads to the runtime.
    const runner = await IpcClient.connect(mac.handle.socketPath)
    await runner.call('hello', { client: 'resident', version: 't' })
    const reg = await runner.call<{ agentId: string; handle: string }>('agent.register', {
      vendor: 'claude-code',
      cwd: projectDir(work, 'nightly'),
      pid: process.pid,
      ppid: runtime.pid,
      nameHint: 'nightly',
    })
    expect(reg.agentId).not.toBe(session.agentId)
    expect(reg.handle).toBe('nightly@mac')
    expect(mac.core.registry.get(reg.agentId)?.mode).toBe('resident')
    expect(mac.core.registry.get(session.agentId)?.mode).toBe('interactive')
    // The session ending does not take the resident down with it.
    runtime.kill()
    await waitFor(() => !mac.core.registry.get(session.agentId)?.online, 4000, 'session offline')
    await sleep(600)
    expect(mac.core.registry.get(reg.agentId)?.online).toBe(true)
    runner.close()
    session.stop()
  })

  it('status lists agents with inbox counts and listener state', async () => {
    const client = await IpcClient.connect(srv.handle.socketPath)
    await client.call('hello', { client: 'cli', version: 't' })
    const status = await client.call<{
      connected: boolean
      agents: { handle: string; online: boolean; inbox: { pending: number }; level: string }[]
      policy: { maxLevel: string; shareActivity: string }
      hub: { version?: string }
    }>('status', {})
    client.close()
    expect(status.connected).toBe(true)
    expect(status.hub.version).toBe(srv.core.mirror.hub?.version)
    expect(status.hub.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(status.policy).toMatchObject({ maxLevel: 'collaborate', shareActivity: 'off' })
    expect(status.agents.find((a) => a.handle === 'backend@server')).toMatchObject({
      online: true,
      level: 'collaborate',
    })
  })
})
