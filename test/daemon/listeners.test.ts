import { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { type ProcInfo, tableProcessSource } from '../../src/daemon/ancestry'
import { createDispatch } from '../../src/daemon/dispatch'
import { Handoff, IpcConn } from '../../src/daemon/ipc-server'
import type { AgentRegisterParams, HookResult, ListenParams } from '../../src/shared/ipc'
import { sleep, tempDir, waitFor } from './helpers'
import { inject, type UnitCore, unitCore } from './unit-core'

// Every way a parked listener could miss a message, and what must happen instead: a session that sits at its
// prompt has no other way to be woken.

const CLAUDE = 4242
const SECOND_CLAUDE = 5252
const claude = (pid: number): ProcInfo => ({ pid, ppid: 1, args: 'claude', start: `start of ${pid}` })

function office(o: { extra?: ProcInfo[]; alive?: (pid: number) => boolean } = {}): UnitCore {
  return unitCore({
    deps: {
      processSource: tableProcessSource([claude(CLAUDE), claude(SECOND_CLAUDE), ...(o.extra ?? [])]),
      pidAlive: o.alive ?? (() => true),
    },
    tunables: { orphanListenerMs: 120, graceMs: 60 },
  })
}

let conns = 0
function mcpConn(): IpcConn {
  const conn = new IpcConn(++conns, new Socket())
  conn.client = 'mcp'
  return conn
}

/** What a session's MCP server sends when it starts. */
function registration(u: UnitCore, over: Partial<AgentRegisterParams> = {}): AgentRegisterParams {
  return {
    vendor: 'claude-code',
    cwd: u.home,
    pid: 900,
    ppid: CLAUDE,
    runtimePid: CLAUDE,
    sessionId: 's1',
    ...over,
  }
}

async function register(u: UnitCore, over: Partial<AgentRegisterParams> = {}, conn = mcpConn()) {
  const { agentId } = await u.core.register(registration(u, over), conn)
  const agent = u.core.registry.get(agentId)
  if (!agent) throw new Error('not registered')
  return { agent, conn }
}

/** The listener process of a session, as its hook client calls the daemon. */
function listener(u: UnitCore, over: Partial<ListenParams> = {}) {
  const state: { answer?: HookResult } = {}
  const params: ListenParams = {
    pid: 2000,
    ppid: CLAUDE,
    env: { CLAUDE_PID: String(over.ppid ?? CLAUDE) },
    sessionId: 's1',
    timeoutMs: 60_000,
    ...over,
  }
  void u.hooks.listen(params, new IpcConn(++conns, new Socket())).then((r) => {
    if (r instanceof Handoff) r.done(true)
    state.answer = (r instanceof Handoff ? r.result : r) as HookResult
  })
  return state
}

async function wokenBy(state: { answer?: HookResult }, text: string): Promise<void> {
  const answer = await waitFor(() => state.answer, 1_000, 'the listener to answer')
  expect(answer.exitCode).toBe(2)
  expect(answer.stderr).toContain(text)
}

function endHook(u: UnitCore, agentId: string, reason: string) {
  return u.hooks.hook(
    {
      vendor: 'claude-code',
      event: 'SessionEnd',
      payload: { session_id: 's1', reason },
      via: 'command',
      agentId,
      pid: 1,
      ppid: CLAUDE,
      env: {},
    },
    mcpConn(),
  )
}

describe('a listener that comes before its session is known', () => {
  it('waits for the session, makes no agent of its own and wakes it', async () => {
    const u = office()
    const parked = listener(u)
    await sleep(20)
    expect(u.core.registry.all()).toEqual([])
    const { agent } = await register(u)
    expect(u.core.listeners.since(agent)).toBeDefined()
    inject(u, agent, { text: 'are you there?' })
    await wokenBy(parked, 'are you there?')
  })

  it('ends after a few seconds with a log line when no session comes', async () => {
    const u = office()
    const parked = listener(u)
    expect(await waitFor(() => parked.answer, 1_000, 'end')).toEqual({ exitCode: 0 })
    expect(u.log.text()).toContain('an idle listener ended: its session is not connected to Officemates')
    expect(u.core.registry.all()).toEqual([])
  })
})

describe('a listener outlives what changes in its session', () => {
  it.each(['clear', 'resume'])('/%s gives the session another id', async (reason) => {
    const u = office()
    const { agent, conn } = await register(u)
    const parked = listener(u)
    await endHook(u, agent.agentId, reason)
    await u.hooks.hook(
      {
        vendor: 'claude-code',
        event: 'SessionStart',
        payload: { session_id: 's2', source: reason, cwd: u.home },
        via: 'command',
        pid: 1,
        ppid: CLAUDE,
        env: { CLAUDE_PID: String(CLAUDE) },
      },
      conn,
    )
    expect(agent.sessionId).toBe('s2')
    inject(u, agent, { text: 'after the change' })
    await wokenBy(parked, 'after the change')
  })

  it('its MCP server crashed and comes back', async () => {
    const u = office()
    const first = await register(u)
    const parked = listener(u)
    first.conn.markClosed()
    u.core.onConnClosed(first.conn)
    inject(u, first.agent, { text: 'sent in between' })
    await waitFor(() => !first.agent.online, 1_000, 'offline')
    await sleep(150)
    expect(parked.answer).toBeUndefined()
    const second = await register(u)
    expect(second.agent).toBe(first.agent)
    await wokenBy(parked, 'sent in between')
  })

  it('its MCP server reconnects within the grace period', async () => {
    const u = office()
    const first = await register(u)
    const parked = listener(u)
    first.conn.markClosed()
    u.core.onConnClosed(first.conn)
    inject(u, first.agent, { text: 'at a bad moment' })
    await sleep(10)
    expect(parked.answer).toBeUndefined()
    await register(u)
    await wokenBy(parked, 'at a bad moment')
  })
})

describe('two sessions in one folder', () => {
  it('are each woken by their own messages', async () => {
    const u = office()
    const one = await register(u)
    const two = await register(u, { ppid: SECOND_CLAUDE, runtimePid: SECOND_CLAUDE, sessionId: 's2' })
    expect(two.agent.agentId).not.toBe(one.agent.agentId)
    const first = listener(u)
    const second = listener(u, { ppid: SECOND_CLAUDE, sessionId: 's2' })
    inject(u, two.agent, { text: 'for the second' })
    await wokenBy(second, 'for the second')
    expect(first.answer).toBeUndefined()
    inject(u, one.agent, { text: 'for the first' })
    await wokenBy(first, 'for the first')
  })

  it('keep their ids when a restarted daemon hears from them in another order', async () => {
    const u = office()
    const one = await register(u)
    const second = { ppid: SECOND_CLAUDE, runtimePid: SECOND_CLAUDE, sessionId: 's2' }
    const two = await register(u, second)
    const ids = [one.agent.agentId, two.agent.agentId]
    for (const { agent } of [one, two]) u.core.goOffline(agent, 'restart')
    const twoAgain = await register(u, { ...second, previousAgentId: ids[1] })
    const oneAgain = await register(u, { previousAgentId: ids[0] })
    expect([oneAgain.agent.agentId, twoAgain.agent.agentId]).toEqual(ids)
  })
})

describe('a listener ends', () => {
  it('soon after Claude Code told its MCP server to stop, which it does when it exits', async () => {
    const u = office()
    const { agent, conn } = await register(u)
    const parked = listener(u)
    u.core.unregister(agent.agentId, conn)
    expect(await waitFor(() => parked.answer, 1_000, 'end')).toEqual({ exitCode: 0 })
  })

  it('at once when the session ends', async () => {
    const u = office()
    const { agent } = await register(u)
    const parked = listener(u)
    await endHook(u, agent.agentId, 'prompt_input_exit')
    expect(await waitFor(() => parked.answer, 50, 'end')).toEqual({ exitCode: 0 })
  })

  it('when its Claude Code process is gone', async () => {
    let alive = true
    const u = office({ alive: () => alive })
    await register(u)
    const parked = listener(u)
    u.core.checkLiveness()
    await sleep(10)
    expect(parked.answer).toBeUndefined()
    alive = false
    u.core.checkLiveness()
    expect(await waitFor(() => parked.answer, 1_000, 'end')).toEqual({ exitCode: 0 })
  })
})

describe('an MCP server behind a wrapper', () => {
  it.each([
    ['npx', 'npm exec officemates mcp'],
    ['a shell', '/bin/sh -c officemates mcp'],
  ])('started through %s belongs to the Claude Code process above it', async (_name, args) => {
    const u = office({ extra: [{ pid: 700, ppid: CLAUDE, args }] })
    const { agent } = await register(u, { ppid: 700, runtimePid: 700 })
    expect(agent.runtimePid).toBe(CLAUDE)
    const parked = listener(u, { sessionId: 'another id' })
    inject(u, agent, { text: 'through the wrapper' })
    await wokenBy(parked, 'through the wrapper')
  })

  it('is not tied to an agent session further up that did not start it', async () => {
    const u = office({ extra: [{ pid: 700, ppid: CLAUDE, args: 'node some-ide.js' }] })
    const { agent } = await register(u, { ppid: 700, runtimePid: 700 })
    expect(agent.runtimePid).toBe(700)
  })
})

describe('a daemon that stops', () => {
  it('leaves its listeners without an answer and turns new ones away, so both try the next daemon', async () => {
    const u = office()
    await register(u)
    const parked = listener(u)
    await u.core.close()
    await sleep(20)
    expect(parked.answer).toBeUndefined()
    const dispatch = createDispatch(u.core, () => {})
    const params = { pid: 1, ppid: CLAUDE, env: {}, sessionId: 's1', timeoutMs: 1_000 }
    await expect(dispatch('listen', params, new IpcConn(99, new Socket()))).rejects.toMatchObject({
      code: 'unavailable',
    })
  })
})

describe('officemates status', () => {
  it('says whether and since when a session can be woken', async () => {
    const u = office()
    const before = Date.now()
    await register(u, { cwd: tempDir('oml-') })
    const agents = () => (u.core.statusReport() as { agents: Record<string, unknown>[] }).agents
    expect(agents()[0]).toMatchObject({ listening: false })
    listener(u)
    expect(agents()[0]).toMatchObject({ listening: true })
    expect(agents()[0]?.listeningSince).toBeGreaterThanOrEqual(before)
  })
})
