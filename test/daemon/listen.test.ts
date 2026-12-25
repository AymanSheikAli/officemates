import { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { tableProcessSource } from '../../src/daemon/ancestry'
import { Handoff, IpcConn } from '../../src/daemon/ipc-server'
import { residentWait } from '../../src/daemon/resident-wait'
import type { HookParams, HookResult, ListenParams } from '../../src/shared/ipc'
import { sleep } from './helpers'
import { inject, type UnitCore, unitAgent, unitCore } from './unit-core'

function listenParams(sessionId = 'sess-1', timeoutMs = 60_000): ListenParams {
  return { pid: 2000, ppid: 4242, env: { CLAUDE_PID: '4242' }, sessionId, timeoutMs }
}

function hookParams(event: string, agentId: string, payload: Record<string, unknown> = {}): HookParams {
  return {
    vendor: 'claude-code',
    event,
    payload: { session_id: 'sess-1', ...payload },
    via: 'mcp_tool',
    agentId,
    pid: 1000,
    ppid: 4242,
    env: {},
  }
}

async function settle(p: Promise<unknown>, delivered = true): Promise<HookResult> {
  const r = await p
  if (r instanceof Handoff) {
    r.done(delivered)
    return r.result as HookResult
  }
  return r as HookResult
}

function race<T>(p: Promise<T>, ms = 50): Promise<T | 'pending'> {
  return Promise.race([p, sleep(ms).then(() => 'pending' as const)])
}

async function stopTurn(u: UnitCore, agentId: string) {
  const r = await u.hooks.hook(hookParams('Stop', agentId, { stop_hook_active: 'true' }), u.conn)
  if (r instanceof Handoff) r.done(true)
}

describe('idle listener (asyncRewake)', () => {
  it('resolves at once with exit 2 and a marked wake text when messages wait and the session is idle', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const item = inject(u, a, { text: 'deploy finished' })
    const r = await settle(u.hooks.listen(listenParams(), u.conn))
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toMatch(/^\[officemates:wake:[0-9a-z]{12}\] Not an error:/)
    expect(r.stderr).toContain('deploy finished')
    expect(item.state).toBe('delivered')
    expect(item.via).toBe('listen')
    // The woken turn's prompt carries the marker: that turn is peer-originated.
    const prompt = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${r.stderr}\n</system-reminder>`
    const ups = await settle(
      u.hooks.hook(hookParams('UserPromptSubmit', a.agentId, { prompt_id: 'w1', prompt }), u.conn),
    )
    expect(ups.turn).toEqual({ promptId: 'w1', peerInfluenced: true, colleagueText: true })
    expect(a.turns.forPrompt('w1').origin).toBe('peer')
  })

  it('waits while idle and wakes when a message arrives', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const p = u.hooks.listen(listenParams(), u.conn)
    expect(await race(p)).toBe('pending')
    inject(u, a, { text: 'ping' })
    const r = await settle(p)
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain('ping')
  })

  it('never wakes a busy session; the end of the turn does', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    await settle(
      u.hooks.hook(hookParams('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'work' }), u.conn),
    )
    const p = u.hooks.listen(listenParams(), u.conn)
    inject(u, a)
    expect(await race(p)).toBe('pending')
    await stopTurn(u, a.agentId)
    const r = await settle(p)
    expect(r.exitCode).toBe(2)
  })

  it('a newer listener supersedes the older one (exit 0)', async () => {
    const u = unitCore()
    await unitAgent(u)
    const first = u.hooks.listen(listenParams(), u.conn)
    const second = u.hooks.listen(listenParams(), u.conn)
    expect(await settle(first)).toEqual({ exitCode: 0 })
    expect(await race(second)).toBe('pending')
  })

  it('ends quietly on session end and on timeout', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const p = u.hooks.listen(listenParams(), u.conn)
    await u.hooks.hook(
      { ...hookParams('SessionEnd', a.agentId, { reason: 'other' }), via: 'command' },
      u.conn,
    )
    expect(await settle(p)).toEqual({ exitCode: 0 })

    const v = unitCore()
    await unitAgent(v)
    expect(await settle(v.hooks.listen(listenParams('sess-1', 30), v.conn))).toEqual({ exitCode: 0 })
  })

  it('a listener that is gone when the wake is written leaves the messages pending', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const item = inject(u, a)
    const r = await settle(u.hooks.listen(listenParams(), u.conn), false)
    expect(r.exitCode).toBe(2)
    expect(item.state).toBe('pending')
  })

  it('retires at once for unattended claude -p runs and for residents', async () => {
    const u = unitCore({
      deps: { processSource: tableProcessSource([{ pid: 4242, ppid: 1, args: 'claude -p do the thing' }]) },
    })
    const a = await unitAgent(u)
    inject(u, a)
    expect(await settle(u.hooks.listen(listenParams(), u.conn))).toEqual({ exitCode: 0 })
    expect(u.core.listeners.since(a)).toBeUndefined()
    const r = unitCore()
    const resident = await unitAgent(r, { mode: 'resident' })
    const params = listenParams()
    params.env.OFFICEMATES_AGENT_ID = resident.agentId
    expect(await settle(r.hooks.listen(params, r.conn))).toEqual({ exitCode: 0 })
  })

  it('a listener that starts while a claude -p run shuts down does not bring its agent back online', async () => {
    // Real order at the end of a -p run: Stop spawns the async listener, claude closes its MCP server
    // (the agent goes offline), the listener connects ~100 ms later, then SessionEnd arrives.
    const u = unitCore({
      deps: { processSource: tableProcessSource([{ pid: 4242, ppid: 1, args: 'claude -p do the thing' }]) },
    })
    const a = await unitAgent(u)
    u.core.unregister(a.agentId, u.conn)
    expect(a.online).toBe(false)
    const params = listenParams()
    params.env.CLAUDE_PROJECT_DIR = u.home
    expect(await settle(u.hooks.listen(params, u.conn))).toEqual({ exitCode: 0 })
    expect(u.core.registry.all().filter((x) => x.online)).toEqual([])
    expect(u.log.text().match(/agent registered/g)?.length).toBe(1)
  })

  it('a closed listener connection retires it', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const conn = new IpcConn(9, new Socket())
    const p = u.hooks.listen(listenParams(), conn)
    conn.markClosed()
    expect(await settle(p)).toEqual({ exitCode: 0 })
    expect(u.core.listeners.since(a)).toBeUndefined()
  })

  it('the idle fuse stops automatic wakes until the user prompts again', async () => {
    const u = unitCore({ tunables: { maxPeerChain: 2 } })
    const a = await unitAgent(u)
    for (let i = 0; i < 2; i++) {
      inject(u, a)
      const r = await settle(u.hooks.listen(listenParams(), u.conn))
      const prompt = `Stop hook blocking error from command "Stop": ${r.stderr}`
      await settle(
        u.hooks.hook(hookParams('UserPromptSubmit', a.agentId, { prompt_id: `w${i}`, prompt }), u.conn),
      )
      await stopTurn(u, a.agentId)
    }
    const held = inject(u, a)
    const p = u.hooks.listen(listenParams(), u.conn)
    expect(await race(p)).toBe('pending')
    expect(a.fused).toBe(true)
    expect(a.status.note).toBe('paused: possible loop')
    expect(u.log.text()).toContain('possible loop')
    const ups = await settle(
      u.hooks.hook(hookParams('UserPromptSubmit', a.agentId, { prompt_id: 'u1', prompt: 'hi' }), u.conn),
    )
    expect(ups.stdout).toContain(held.envelope.text)
    expect(a.fused).toBe(false)
    await u.core.close()
  })

  it('a stale busy flag (interrupted turn, no Stop) stops blocking wakes', async () => {
    let now = 1_000_000
    const u = unitCore({
      deps: { now: () => now, pidAlive: () => true },
      tunables: { busyStaleMs: 60_000 },
    })
    const a = await unitAgent(u)
    await settle(u.hooks.hook(hookParams('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }), u.conn))
    const p = u.hooks.listen(listenParams(), u.conn)
    inject(u, a)
    expect(await race(p)).toBe('pending')
    now += 61_000
    u.core.checkLiveness()
    expect((await settle(p)).exitCode).toBe(2)
  })
})

describe('resident.wait', () => {
  it('returns at once when messages wait, otherwise when one arrives', async () => {
    const u = unitCore()
    const a = await unitAgent(u, { mode: 'resident' })
    inject(u, a, { text: 'first job' })
    const r1 = (await settle(
      residentWait(u.core, a.agentId, 5000, u.conn) as Promise<unknown>,
    )) as unknown as {
      messages: { text: string; from: string; id: string }[]
      text: string
    }
    expect(r1.messages.map((m) => m.text)).toEqual(['first job'])
    expect(r1.text).toMatch(/^\[officemates:wake:[0-9a-z]{12}\] New messages, delivered by Officemates\./)
    const p = residentWait(u.core, a.agentId, 5000, u.conn)
    expect(await race(p as Promise<unknown>)).toBe('pending')
    inject(u, a, { text: 'second job' })
    const r2 = (await settle(p as Promise<unknown>)) as unknown as { messages: { text: string }[] }
    expect(r2.messages.map((m) => m.text)).toEqual(['second job'])
  })

  it('times out with no messages and rejects unknown agents', async () => {
    const u = unitCore()
    const a = await unitAgent(u, { mode: 'resident' })
    expect(await residentWait(u.core, a.agentId, 20, u.conn)).toEqual({ messages: [] })
    await expect(residentWait(u.core, 'a_zzzzzzzzzzzzzzzz', 20, u.conn)).rejects.toThrow('unknown agent')
  })
})
