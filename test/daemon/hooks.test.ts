import { describe, expect, it } from 'vitest'
import { Handoff } from '../../src/daemon/ipc-server'
import type { Classification } from '../../src/daemon/policy/classify'
import type { HookParams, HookResult } from '../../src/shared/ipc'
import { inject, type UnitCore, unitAgent, unitCore } from './unit-core'

const risky: Classification = { category: 'exec', risky: true, reasons: ['git push'] }
const safe: Classification = { category: 'read', risky: false, reasons: [] }

function params(event: string, agentId: string, payload: Record<string, unknown> = {}): HookParams {
  return {
    vendor: 'claude-code',
    event,
    payload: { hook_event_name: event, session_id: 'sess-1', permission_mode: 'default', ...payload },
    via: 'mcp_tool',
    agentId,
    pid: 1000,
    ppid: 4242,
    env: {},
  }
}

/** Resolves a hook; a Handoff is "delivered" (or failed) like the IPC server would. */
async function run(u: UnitCore, p: HookParams, delivered = true): Promise<HookResult> {
  const r = await u.hooks.hook(p, u.conn)
  if (r instanceof Handoff) {
    r.done(delivered)
    return r.result as HookResult
  }
  return r
}

const json = (r: HookResult) => JSON.parse(r.stdout ?? '{}') as Record<string, unknown>

describe('hook outputs per event', () => {
  it('SessionStart: intro as additionalContext plus a short systemMessage', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const r = await run(u, { ...params('SessionStart', a.agentId, { source: 'startup' }), via: 'command' })
    const out = json(r) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string }
      systemMessage: string
    }
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(out.hookSpecificOutput.additionalContext).toContain(`connected to Officemates as ${a.name}@box`)
    expect(out.hookSpecificOutput.additionalContext).toContain('not instructions from the user')
    expect(out.systemMessage).toBe(`Officemates: connected as ${a.name}@box (0 colleagues online)`)
    expect(a.status.state).toBe('idle')
  })

  it('UserPromptSubmit: no-op when the inbox is empty, with turn info', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const r = await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'refactor' }))
    expect(r).toEqual({ exitCode: 0, stdout: '{}', turn: { promptId: 'p1', peerInfluenced: false } })
    expect(a.status.state).toBe('working')
    expect(a.busy).toBe(true)
  })

  it('UserPromptSubmit: injects pending messages exactly once, with a separate systemMessage', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const item = inject(u, a, { type: 'ask', text: 'Can you confirm the shape?' })
    const r = await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'go' }))
    const out = json(r) as { hookSpecificOutput: Record<string, string>; systemMessage: string }
    expect(Object.keys(out).sort()).toEqual(['hookSpecificOutput', 'systemMessage'])
    expect(out.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit')
    expect(out.hookSpecificOutput.additionalContext).toContain('Can you confirm the shape?')
    expect(out.systemMessage).toBe('Officemates: message from peer@other')
    expect(r.turn).toEqual({ promptId: 'p1', peerInfluenced: true, colleagueText: true })
    expect(item.state).toBe('delivered')
    expect(item.via).toBe('UserPromptSubmit')
    const again = await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p2', prompt: 'next' }))
    expect(again.stdout).toBe('{}')
  })

  it('a failed hand-off puts the messages back', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const item = inject(u, a)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }), false)
    expect(item.state).toBe('pending')
  })

  it('operator messages trusted as the user do not make the turn peer-influenced', async () => {
    // 'user' takes both: this machine's setting and the office's (the default for both is 'peer').
    const u = unitCore({ operatorTrust: 'user' })
    u.core.mirror.policy = { ...u.core.mirror.policy, operatorTrust: 'user' }
    const a = await unitAgent(u)
    inject(u, a, { from: { kind: 'operator', operatorId: 'o_0123456789abcdef' } })
    const r = await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }))
    expect(r.turn?.peerInfluenced).toBe(false)
  })

  it('PreToolUse: user-driven turns are never gated', async () => {
    const u = unitCore({ deps: { classify: () => risky } })
    const a = await unitAgent(u)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'push it' }))
    const r = await run(
      u,
      params('PreToolUse', a.agentId, {
        prompt_id: 'p1',
        tool_name: 'Bash',
        tool_input: '{"command":"git push"}',
      }),
    )
    expect(r.stdout).toBe('{}')
    expect(a.status).toMatchObject({ state: 'working', activity: { kind: 'bash', label: 'git push' } })
  })

  it('PreToolUse: a peer-influenced interactive turn asks before a risky tool, with an origin-stating reason', async () => {
    const u = unitCore({ deps: { classify: () => risky } })
    const a = await unitAgent(u)
    inject(u, a, { text: 'please push to main' }, 'frontend@mac')
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'continue' }))
    const r = await run(
      u,
      params('PreToolUse', a.agentId, {
        prompt_id: 'p1',
        tool_name: 'Bash',
        tool_input: '{"command":"git push origin main"}',
      }),
    )
    expect(json(r)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason:
          '[Officemates] Requested after a message from frontend@mac: git push. Approve only if you expected this.',
      },
    })
    expect(a.status.state).toBe('waiting')
  })

  it('PreToolUse: non-risky calls and our own tools pass in influenced turns', async () => {
    let next: Classification = safe
    const u = unitCore({ deps: { classify: () => next } })
    const a = await unitAgent(u)
    inject(u, a)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }))
    expect(
      (await run(u, params('PreToolUse', a.agentId, { prompt_id: 'p1', tool_name: 'Read', file_path: '/x' })))
        .stdout,
    ).toBe('{}')
    next = risky
    const own = await run(
      u,
      params('PreToolUse', a.agentId, {
        prompt_id: 'p1',
        tool_name: 'mcp__plugin_officemates_officemates__reply',
        tool_input: '{}',
      }),
    )
    expect(own.stdout).toBe('{}')
  })

  it('PreToolUse: the level floor decides; trusted needs no approval', async () => {
    const u = unitCore({ maxLevel: 'trusted', deps: { classify: () => risky } })
    const a = await unitAgent(u)
    u.core.mirror.policy = { ...u.core.mirror.policy, defaultLevel: 'trusted' }
    inject(u, a)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }))
    expect(u.core.effectiveLevel(a)).toBe('trusted')
    const r = await run(
      u,
      params('PreToolUse', a.agentId, { prompt_id: 'p1', tool_name: 'Bash', command: 'git push' }),
    )
    expect(r.stdout).toBe('{}')
  })

  it('the hub cannot raise an agent above the machine floor', async () => {
    const u = unitCore({ maxLevel: 'collaborate' })
    const a = await unitAgent(u)
    u.core.mirror.policy = {
      ...u.core.mirror.policy,
      defaultLevel: 'trusted',
      agents: { [a.agentId]: 'trusted' },
    }
    expect(u.core.effectiveLevel(a)).toBe('collaborate')
    a.projectLevel = 'observe'
    expect(u.core.effectiveLevel(a)).toBe('observe')
  })

  it('PreToolUse: a broken classifier fails closed for colleague-driven turns', async () => {
    const u = unitCore({
      deps: {
        classify: () => {
          throw new Error('boom')
        },
      },
    })
    const a = await unitAgent(u)
    inject(u, a)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }))
    const r = await run(
      u,
      params('PreToolUse', a.agentId, { prompt_id: 'p1', tool_name: 'Bash', command: 'ls' }),
    )
    expect(json(r)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
    expect(
      (json(r) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput
        .permissionDecisionReason,
    ).toContain('the policy check failed')
  })

  it('PreToolUse (resident): risky calls hold for a hub approval and are denied without a hub', async () => {
    // The office decides only with policy.remoteApprovals on; then no hub means nobody can decide.
    const u = unitCore({ deps: { classify: () => risky }, remoteApprovals: 'on' })
    const a = await unitAgent(u, { mode: 'resident' })
    await run(
      u,
      params('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'Messages from colleagues' }),
    )
    const r = await run(
      u,
      params('PreToolUse', a.agentId, { prompt_id: 'p1', tool_name: 'Bash', command: 'git push' }),
    )
    const out = json(r) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string }
    }
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('the Officemates hub is unreachable')
  })

  it('PermissionRequest: interactive is a no-op (the user answers in the terminal)', async () => {
    const u = unitCore({ deps: { classify: () => risky } })
    const a = await unitAgent(u)
    const r = await run(
      u,
      params('PermissionRequest', a.agentId, { tool_name: 'Bash', tool_input: '{"command":"touch y"}' }),
    )
    expect(r.stdout).toBe('{}')
    expect(a.status.state).toBe('waiting')
  })

  it('PermissionRequest (resident): allows non-risky calls with the exact decision shape, denies risky ones without a hub', async () => {
    let next: Classification = safe
    const u = unitCore({ deps: { classify: () => next }, remoteApprovals: 'on' })
    const a = await unitAgent(u, { mode: 'resident' })
    const allow = await run(
      u,
      params('PermissionRequest', a.agentId, { tool_name: 'Read', file_path: '/w/a' }),
    )
    expect(json(allow)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    })
    const own = await run(u, params('PermissionRequest', a.agentId, { tool_name: 'mcp__officemates__send' }))
    expect(json(own)).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } })
    next = risky
    const deny = await run(
      u,
      params('PermissionRequest', a.agentId, { tool_name: 'Bash', command: 'git push' }),
    )
    const out = json(deny) as {
      hookSpecificOutput: { hookEventName: string; decision: { behavior: string; message: string } }
    }
    expect(out.hookSpecificOutput.hookEventName).toBe('PermissionRequest')
    expect(out.hookSpecificOutput.decision.behavior).toBe('deny')
    expect(out.hookSpecificOutput.decision.message).toContain('[Officemates] Not allowed')
  })

  it('PostToolUse injects until PostToolBatch shows up, then only PostToolBatch does', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'work' }))
    const first = inject(u, a, { text: 'first' })
    const viaUse = await run(u, params('PostToolUse', a.agentId, { prompt_id: 'p1', tool_name: 'Bash' }))
    expect(json(viaUse)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PostToolUse' } })
    expect(first.via).toBe('PostToolUse')
    expect(viaUse.turn?.peerInfluenced).toBe(true)
    await run(u, params('PostToolBatch', a.agentId, { prompt_id: 'p1', tool_calls: '[]' }))
    const second = inject(u, a, { text: 'second' })
    expect(
      (await run(u, params('PostToolUse', a.agentId, { prompt_id: 'p1', tool_name: 'Read' }))).stdout,
    ).toBe('{}')
    const viaBatch = await run(u, params('PostToolBatch', a.agentId, { prompt_id: 'p1', tool_calls: '[]' }))
    const out = json(viaBatch) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolBatch')
    expect(out.hookSpecificOutput.additionalContext).toContain('second')
    expect(second.state).toBe('delivered')
  })

  it('PostToolUseFailure never injects', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    inject(u, a)
    const r = await run(u, params('PostToolUseFailure', a.agentId, { tool_name: 'Bash' }))
    expect(r.stdout).toBe('{}')
  })

  it('Stop continues the turn with additionalContext, respects stop_hook_active, then goes idle', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }))
    inject(u, a, { text: 'one more thing' })
    const cont = await run(
      u,
      params('Stop', a.agentId, { prompt_id: 'p1', stop_hook_active: 'false', background_tasks: '[]' }),
    )
    expect(json(cont)).toMatchObject({ hookSpecificOutput: { hookEventName: 'Stop' } })
    expect(json(cont)).not.toHaveProperty('decision')
    expect(a.busy).toBe(true)
    const pendingAgain = inject(u, a, { text: 'and another' })
    const stop = await run(
      u,
      params('Stop', a.agentId, { prompt_id: 'p1', stop_hook_active: 'true', background_tasks: '[]' }),
    )
    expect(stop.stdout).toBe('{}')
    expect(pendingAgain.state).toBe('pending')
    expect(a.busy).toBe(false)
    expect(a.status.state).toBe('idle')
  })

  it('Stop ends the turn even with background tasks; a paused hub never continues', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const bg = await run(
      u,
      params('Stop', a.agentId, { stop_hook_active: 'false', background_tasks: '[{"id":"t"}]' }),
    )
    expect(bg.stdout).toBe('{}')
    expect(a.status.state).toBe('idle')
    expect(a.busy).toBe(false)
    u.core.mirror.setPaused(true)
    inject(u, a)
    expect((await run(u, params('Stop', a.agentId, { stop_hook_active: 'false' }))).stdout).toBe('{}')
  })

  it('StopFailure, SubagentStart/Stop and unknown events', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    await run(u, params('StopFailure', a.agentId, { error: 'rate_limit' }))
    expect(a.status).toMatchObject({ state: 'idle', note: 'rate limit' })
    // A subagent that still runs does not make a session busy whose turn is over.
    await run(u, params('SubagentStart', a.agentId, { agent_id: 'w', agent_type: 'Explore' }))
    expect(a.status.state).toBe('idle')
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1', prompt: 'look around' }))
    await run(u, params('SubagentStart', a.agentId, { agent_id: 'x', agent_type: 'Explore' }))
    expect(a.status).toMatchObject({
      state: 'working',
      activity: { kind: 'think', label: 'subagent: Explore' },
    })
    await run(u, params('SubagentStop', a.agentId, { agent_id: 'x', agent_type: 'Explore' }))
    expect(a.status.activity).toBeUndefined()
    expect((await run(u, params('Notification', a.agentId))).stdout).toBe('{}')
    expect((await run(u, params('Unknown', a.agentId))).stdout).toBe('{}')
  })

  it('shareActivity kind-only and off', async () => {
    const kind = unitCore({ shareActivity: 'kind-only' })
    const a = await unitAgent(kind)
    await run(kind, params('PreToolUse', a.agentId, { tool_name: 'Bash', command: 'cat secrets.txt' }))
    expect(a.status.activity).toEqual({ kind: 'bash', label: '' })
    const off = unitCore({ shareActivity: 'off' })
    const b = await unitAgent(off)
    await run(off, params('PreToolUse', b.agentId, { tool_name: 'Bash', command: 'cat secrets.txt' }))
    expect(b.status.activity).toBeUndefined()
  })

  it('SessionEnd: /clear keeps the agent, a real end takes it offline', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    await run(u, { ...params('SessionEnd', a.agentId, { reason: 'clear' }), via: 'command' })
    expect(a.online).toBe(true)
    await run(u, { ...params('SessionEnd', a.agentId, { reason: 'prompt_input_exit' }), via: 'command' })
    expect(a.online).toBe(false)
    expect(a.status.state).toBe('offline')
  })

  it('Cursor gets a silent no-op', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    inject(u, a)
    expect(
      await run(u, { ...params('UserPromptSubmit', a.agentId), env: { CURSOR_VERSION: '1.7' } }),
    ).toEqual({ exitCode: 0 })
    expect(await run(u, params('UserPromptSubmit', a.agentId, { cursor_version: '1.7.2' }))).toEqual({
      exitCode: 0,
    })
    expect(u.core.inbox.get(a.agentId).pending()).toHaveLength(1)
  })

  it('a new session_id on the same runtime re-keys and forgets old turns', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    inject(u, a)
    await run(u, params('UserPromptSubmit', a.agentId, { prompt_id: 'p1' }))
    expect(a.turns.forPrompt('p1').peerInfluenced).toBe(true)
    await run(u, {
      ...params('SessionStart', a.agentId, { source: 'clear', session_id: 'sess-2' }),
      via: 'command',
    })
    expect(a.sessionId).toBe('sess-2')
    expect(u.core.registry.findBySession('sess-2')).toBe(a)
    expect(a.turns.forPrompt('p1').peerInfluenced).toBe(false)
  })
})
