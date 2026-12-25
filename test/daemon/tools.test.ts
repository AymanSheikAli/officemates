import { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { Handoff, IpcConn } from '../../src/daemon/ipc-server'
import type { ToolResult } from '../../src/shared/ipc'
import { sleep } from './helpers'
import { inject, type UnitCore, unitAgent, unitCore } from './unit-core'

async function call(
  u: UnitCore,
  agentId: string,
  name: string,
  args: Record<string, unknown> = {},
  conn = u.conn,
) {
  // Like Claude Code: the PreToolUse hook for this call passed first (it admits one call of the tool).
  u.core.registry.get(agentId)?.turns.admitTool(name)
  const r = await u.tools.call({ agentId, name, args }, conn)
  if (r instanceof Handoff) {
    r.done(true)
    return r.result as ToolResult
  }
  return r
}

describe('tools without a hub', () => {
  it('whoami says when the hub is not reachable; hub-bound tools fail clearly', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const who = await call(u, a.agentId, 'whoami')
    expect(who.text).toContain('Connection: not connected (reconnecting).')
    const send = await call(u, a.agentId, 'send', { to: 'x', text: 'hi' })
    expect(send.isError).toBe(true)
    const meet = await call(u, a.agentId, 'meeting', { action: 'list' })
    expect(meet.text).toContain('No active meetings')
  })

  it('inbox returns unread messages with a cursor and marks them read', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const m1 = inject(u, a, { text: 'alpha' })
    const r = await call(u, a.agentId, 'inbox')
    expect(r.text).toContain('alpha')
    expect(r.text).toContain(`cursor: ${m1.seq}`)
    expect(m1.state).toBe('delivered')
    expect(m1.via).toBe('inbox')
    expect((await call(u, a.agentId, 'inbox')).text).toContain('No new messages.')
  })

  it('inbox shows messages a hook could only show cut, in full', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const long = inject(u, a, { text: `${'z'.repeat(12_000)}END` })
    const r = await u.hooks.hook(
      {
        vendor: 'claude-code',
        event: 'UserPromptSubmit',
        payload: { prompt_id: 'p' },
        via: 'mcp_tool',
        agentId: a.agentId,
        pid: 1,
        ppid: 4242,
        env: {},
      },
      u.conn,
    )
    if (r instanceof Handoff) r.done(true)
    expect(long.state).toBe('partial')
    const full = await call(u, a.agentId, 'inbox')
    expect(full.text).toContain('zzzzEND')
    expect(long.state).toBe('delivered')
  })

  it('an inbox wait can be cancelled and then takes nothing', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const waiting = call(u, a.agentId, 'inbox', { wait_seconds: 30, _wait: 'w-1' })
    await sleep(30)
    expect((await call(u, a.agentId, '_cancel', { _wait: 'w-1' })).text).toBe('Cancelled.')
    expect((await waiting).text).toBe('Cancelled; nothing was taken from the inbox.')
    expect((await call(u, a.agentId, '_cancel', { _wait: 'w-1' })).text).toBe('Nothing to cancel.')
    const later = inject(u, a)
    expect(later.state).toBe('pending')
  })

  it('an inbox wait ends when its client disconnects', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const conn = new IpcConn(5, new Socket())
    const waiting = call(u, a.agentId, 'inbox', { wait_seconds: 30 }, conn)
    await sleep(20)
    conn.markClosed()
    expect((await waiting).text).toContain('Cancelled')
  })

  it('status notes are scrubbed, capped at 80 characters and clearable', async () => {
    const scrub = (t: string) => ({
      text: t.replace(/TOKEN\w+/g, '[REDACTED:token]'),
      count: /TOKEN/.test(t) ? 1 : 0,
      kinds: /TOKEN/.test(t) ? ['token'] : [],
    })
    const u = unitCore({ deps: { scrub } })
    const a = await unitAgent(u)
    const r = await call(u, a.agentId, 'status', { text: `rotating TOKENabcdef ${'x'.repeat(100)}` })
    expect(r.text).toContain('shortened to 80 characters')
    expect(r.text).toContain('Officemates redacted 1 secret (token) from your note')
    expect(a.status.note).toMatch(/^rotating \[REDACTED:token\] x+$/)
    expect(a.status.note?.length).toBe(80)
    expect((await call(u, a.agentId, 'status', { text: '  ' })).text).toBe('Status note cleared.')
    expect(a.status.note).toBeUndefined()
  })

  it('a failing scrubber stops the send instead of leaking', async () => {
    const u = unitCore({
      deps: {
        scrub: () => {
          throw new Error('regex blew up')
        },
      },
    })
    const a = await unitAgent(u)
    const r = await call(u, a.agentId, 'status', { text: 'hello' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('the secret scrubber failed')
  })

  it('artifact list answers from the local index', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    expect((await call(u, a.agentId, 'artifact', { action: 'list' })).text).toContain('No artifacts known')
    u.core.artifacts.record({
      name: 'plan.md',
      version: 3,
      mime: 'text/markdown',
      size: 10,
      sha256: 'a'.repeat(64),
      by: 'x@y',
      at: 1,
    })
    expect((await call(u, a.agentId, 'artifact', { action: 'list' })).text).toContain(
      '- plan.md v3 · text/markdown · 10 bytes · by x@y',
    )
  })

  it('colleagues reads include_offline as a real boolean', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    u.core.mirror.applyAgent({
      agentId: 'a_1111111111111111',
      name: 'db',
      handle: 'db@server',
      vendor: 'codex',
      mode: 'interactive',
      capabilities: { tools: true },
      deviceId: 'd_0123456789abcdef',
      online: false,
      status: { state: 'offline', since: 0 },
      seat: 0,
      level: 'collaborate',
      lastSeenAt: 0,
    })
    expect((await call(u, a.agentId, 'colleagues', { include_offline: 'false' })).text).toContain(
      'No colleagues are online',
    )
    expect((await call(u, a.agentId, 'colleagues', { include_offline: true })).text).toContain(
      '- db@server · codex · offline',
    )
  })

  it('tool calls for an unknown agent id say so', async () => {
    const u = unitCore()
    const r = await call(u, 'a_zzzzzzzzzzzzzzzz', 'whoami')
    expect(r).toEqual({
      text: 'This session is not registered with the Officemates daemon. Try again in a moment.',
      isError: true,
    })
  })
})
