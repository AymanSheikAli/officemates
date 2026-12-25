import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { isPrintMode, printModeFromEnv } from '../../src/daemon/ancestry'
import type { HookHandlers } from '../../src/daemon/hooks'
import { Handoff, type IpcConn } from '../../src/daemon/ipc-server'
import { HubMirror } from '../../src/daemon/mirror'
import type { HookParams, HookResult } from '../../src/shared/ipc'
import { tableProcessSource } from '../../src/shared/process'
import { DEFAULT_POLICY, type Meeting } from '../../src/shared/protocol'
import { contextOf, MemoryLogger, tempDir } from './helpers'
import { inject, unitCore as makeUnitCore, type UnitCore, unitAgent } from './unit-core'

const homes: string[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** unitCore whose home is removed after the test. */
function unitCore(o: Parameters<typeof makeUnitCore>[0] = {}): UnitCore {
  const u = makeUnitCore(o)
  homes.push(u.home)
  return u
}

// Regression tests for the correctness review of the daemon's hook handling.

function params(
  event: string,
  agentId: string | undefined,
  payload: Record<string, unknown> = {},
  over: Partial<HookParams> = {},
): HookParams {
  return {
    vendor: 'claude-code',
    event,
    payload: { hook_event_name: event, session_id: 'sess-1', permission_mode: 'default', ...payload },
    via: 'mcp_tool',
    ...(agentId ? { agentId } : {}),
    pid: 1000,
    ppid: 4242,
    env: {},
    ...over,
  }
}

async function run(hooks: HookHandlers, conn: IpcConn, p: HookParams): Promise<HookResult> {
  const r = await hooks.hook(p, conn)
  if (r instanceof Handoff) {
    r.done(true)
    return r.result as HookResult
  }
  return r
}

const SUB = { agent_id: 'a3ef067cbf1010a16', agent_type: 'general-purpose' }

describe('finding: colleague messages are injected into subagent contexts', () => {
  it('PostToolUse and PostToolBatch inside a subagent leave messages for the main thread', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    await run(u.hooks, u.conn, params('UserPromptSubmit', a.agentId, { prompt_id: 'P1', prompt: 'go' }))
    await run(u.hooks, u.conn, params('Stop', a.agentId, { prompt_id: 'P1', stop_hook_active: 'false' }))
    expect(a.busy).toBe(false)
    const item = inject(u, a, { text: 'the API answers in cents now' })
    const viaUse = await run(
      u.hooks,
      u.conn,
      params('PostToolUse', a.agentId, {
        ...SUB,
        prompt_id: 'P1',
        tool_name: 'Bash',
        tool_use_id: 'toolu_sub1',
        tool_input: JSON.stringify({ command: 'ls' }),
      }),
    )
    expect(contextOf(viaUse)).toBeUndefined()
    const viaBatch = await run(
      u.hooks,
      u.conn,
      params('PostToolBatch', a.agentId, { ...SUB, prompt_id: 'P1', tool_calls: '[]' }),
    )
    expect(contextOf(viaBatch)).toBeUndefined()
    expect(u.core.inbox.get(a.agentId).get(item.envelope.id)?.state).toBe('pending')
    // The background subagent neither marks the main thread busy nor switches it to batch delivery.
    expect(a.busy).toBe(false)
    expect(a.supportsBatch).toBe(false)
    // The main thread's next tool call delivers it.
    const main = await run(
      u.hooks,
      u.conn,
      params('PostToolUse', a.agentId, {
        prompt_id: 'P2',
        tool_name: 'Read',
        tool_use_id: 'toolu_main',
        tool_input: JSON.stringify({ file_path: 'a.ts' }),
      }),
    )
    expect(contextOf(main)).toContain('the API answers in cents now')
  })
})

describe('finding: interactive prompts containing -p are taken for claude -p', () => {
  it('does not read print mode from words of an initial prompt', () => {
    expect(isPrintMode({ args: 'claude add mkdir -p to the setup script' })).toBe(false)
    expect(isPrintMode({ args: 'claude why does git log -p hang' })).toBe(false)
    expect(isPrintMode({ args: 'claude --verbose explain the -p flag' })).toBe(false)
    expect(isPrintMode({ args: 'claude -p Reply READY' })).toBe(true)
    expect(isPrintMode({ args: 'claude --model haiku -p hi' })).toBe(true)
    expect(isPrintMode({ args: 'claude --settings /tmp/s.json --mcp-config /tmp/m.json -p say hi' })).toBe(
      true,
    )
    expect(isPrintMode({ args: 'claude --print --input-format stream-json' })).toBe(true)
  })

  it('uses exact argv elements when the platform provides them', () => {
    expect(isPrintMode({ args: 'claude fix -p', argv: ['claude', 'fix -p'] })).toBe(false)
    expect(isPrintMode({ args: 'claude fix -p', argv: ['claude', 'fix', '-p'] })).toBe(true)
  })

  it('prefers what Claude Code tells its hooks', () => {
    expect(printModeFromEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toBe(true)
    expect(printModeFromEnv({ CLAUDE_CODE_SESSION_ATTENDED: '0' })).toBe(true)
    expect(printModeFromEnv({ CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(false)
    expect(printModeFromEnv({})).toBeUndefined()
  })

  it('parks the idle listener of an interactive session whose prompt mentions -p', async () => {
    const u = unitCore({
      deps: {
        processSource: tableProcessSource([
          { pid: 4242, ppid: 1, args: 'claude add mkdir -p to the setup script', start: 's' },
        ]),
      },
    })
    const a = await unitAgent(u)
    const listening = u.hooks.listen(
      {
        pid: 5000,
        ppid: 4242,
        env: { CLAUDE_PID: '4242', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 'sess-1' },
        sessionId: 'sess-1',
        timeoutMs: 300,
      },
      u.conn,
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(u.core.listeners.since(a)).toBeDefined()
    await listening
  })

  it('retires the listener of a claude -p run at once, from the hook environment', async () => {
    const u = unitCore({
      deps: { processSource: tableProcessSource([{ pid: 4242, ppid: 1, args: 'claude', start: 's' }]) },
    })
    const a = await unitAgent(u)
    const t0 = Date.now()
    const r = await u.hooks.listen(
      {
        pid: 5000,
        ppid: 4242,
        env: { CLAUDE_PID: '4242', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', CLAUDE_CODE_SESSION_ATTENDED: '0' },
        sessionId: 'sess-1',
        timeoutMs: 3000,
      },
      u.conn,
    )
    expect(r).toEqual({ exitCode: 0 })
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(u.core.listeners.since(a)).toBeUndefined()
  })
})

describe('finding: PostToolUse clears the activity of parallel tools', () => {
  it('keys activity by tool_use_id', async () => {
    const u = unitCore()
    const a = await unitAgent(u)
    const pre = (id: string, tool: string, input: Record<string, unknown>) =>
      run(
        u.hooks,
        u.conn,
        params('PreToolUse', a.agentId, {
          prompt_id: 'P1',
          tool_name: tool,
          tool_use_id: id,
          tool_input: JSON.stringify(input),
        }),
      )
    const post = (id: string, tool: string, failed = false) =>
      run(
        u.hooks,
        u.conn,
        params(failed ? 'PostToolUseFailure' : 'PostToolUse', a.agentId, {
          prompt_id: 'P1',
          tool_name: tool,
          tool_use_id: id,
          tool_input: '{}',
        }),
      )
    await run(u.hooks, u.conn, params('UserPromptSubmit', a.agentId, { prompt_id: 'P1', prompt: 'go' }))
    await pre('t-bash', 'Bash', { command: 'npm test' })
    await pre('t-read', 'Read', { file_path: `${u.home}/src/a.ts` })
    expect(a.status.activity?.kind).toBe('read')
    await post('t-read', 'Read')
    expect(a.status.activity?.kind).toBe('bash')
    await pre('t-grep', 'Grep', { pattern: 'TODO' })
    await post('t-bash', 'Bash', true)
    expect(a.status.activity?.kind).toBe('search')
    await post('t-grep', 'Grep')
    expect(a.status.activity).toBeUndefined()
  })
})

describe('finding: the welcome frame outgrows the device link (machine side)', () => {
  const meeting = (id: string, status: Meeting['status'] = 'active'): Meeting => ({
    meetingId: id,
    topic: id,
    createdBy: { kind: 'system' },
    createdAt: 1,
    status,
    members: [],
    turns: 0,
    maxTurns: 40,
    deadline: 10,
    lastMessageAt: 1,
  })
  const hub = { id: 'h', name: 'hub', publicKey: 'A'.repeat(43), version: 'x' }
  const ids = ['r_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'r_bbbbbbbbbbbbbbbbbbbbbbbbbb', 'r_cccccccccccccccccccccccccc']

  it('a welcome that names every open meeting does not end the ones that follow it', () => {
    const dir = tempDir('omm-')
    homes.push(dir)
    const mirror = new HubMirror(`${dir}/meetings.json`, new MemoryLogger())
    for (const id of ids) mirror.applyMeeting(meeting(id))
    mirror.applyWelcome({
      hub,
      peers: [],
      agents: [],
      meetings: [meeting(ids[0] as string)],
      openMeetings: [ids[0] as string, ids[1] as string],
      policy: DEFAULT_POLICY,
    })
    expect(mirror.meetings.get(ids[1] as string)?.status).toBe('active')
    expect(mirror.meetings.get(ids[2] as string)?.status).toBe('ended')
    mirror.flush()
  })
})
