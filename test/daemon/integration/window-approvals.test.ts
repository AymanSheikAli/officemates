import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Classification } from '../../../src/daemon/policy/classify'
import type { HubCore } from '../../../src/hub/core'
import type { HookResult } from '../../../src/shared/ipc'
import { IpcClient } from '../../../src/shared/ipc-client'
import type { Approval } from '../../../src/shared/protocol'
import {
  FakeMcp,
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

// What an ordinary session asks in its own window, and the office answering it as well. The answers of the real
// program are in test/real-cli.

const classify = (call: { toolName: string; input: Record<string, unknown> }): Classification => {
  const cmd = typeof call.input.command === 'string' ? call.input.command : ''
  return /push/.test(cmd)
    ? { category: 'exec', risky: true, reasons: ['git push sends commits to a remote'] }
    : { category: 'exec', risky: false, reasons: [] }
}

const answerOf = (r: HookResult) =>
  (
    JSON.parse(r.stdout ?? '{}') as {
      hookSpecificOutput?: { decision?: { behavior: string; message?: string }; permissionDecision?: string }
    }
  ).hookSpecificOutput

describe('a question in the window of a session', () => {
  let hub: TestHub
  let hubCore: HubCore
  /** Takes answers from the office, as after `officemates allow work`. */
  let open: TestDaemon
  /** Does not: what a new computer starts with. */
  let closed: TestDaemon
  const sessions: FakeMcp[] = []
  const work = tempDir('omw-')
  let calls = 0

  beforeAll(async () => {
    hub = await startTestHub()
    hubCore = hub.handle.core as HubCore
    open = await startTestDaemon(await joinHome(hub.handle, 'laptop', { remoteApprovals: 'on' }), {
      deps: { classify },
    })
    closed = await startTestDaemon(await joinHome(hub.handle, 'server'), { deps: { classify } })
    await waitConnected(open)
    await waitConnected(closed)
  })

  afterAll(async () => {
    for (const s of sessions) s.stop()
    await open?.stop()
    await closed?.stop()
    await hub?.stop()
  })

  async function session(d: TestDaemon, name: string): Promise<FakeMcp> {
    const s = await FakeMcp.connect(d, { cwd: projectDir(work, name) })
    sessions.push(s)
    await waitFor(() => hubCore.db.getAgent(s.agentId), 4000, 'the agent at the hub')
    return s
  }

  const cards = (s: FakeMcp): Approval[] =>
    hubCore.db.listPendingApprovals().filter((a) => a.agentId === s.agentId)
  const card = (s: FakeMcp): Promise<Approval> => waitFor(() => cards(s)[0], 4000, 'a card in the office')
  const stored = (a: Approval) => hubCore.db.getApproval(a.approvalId)
  const settled = (a: Approval) =>
    waitFor(() => (stored(a)?.status === 'pending' ? undefined : stored(a)), 4000, 'the card to be settled')
  const decide = (a: Approval, decision: 'allow' | 'deny') =>
    hubCore.approvals.decide(a.approvalId, decision, Date.now())

  /** Claude Code is about to run a command: its PreToolUse, then the question in its window. */
  async function ask(s: FakeMcp, command: string, extra: Record<string, unknown> = {}) {
    const id = `toolu_${++calls}`
    const input = { tool_name: 'Bash', tool_input: JSON.stringify({ command }), ...extra }
    await s.hook('PreToolUse', { ...input, tool_use_id: id })
    let result: HookResult | undefined
    const hook = s.hook('PermissionRequest', input).then((r) => {
      result = r
      return r
    })
    return { id, hook, answered: () => result !== undefined }
  }

  it('is allowed in the office', async () => {
    const s = await session(open, 'one')
    const q = await ask(s, 'npm run build')
    const a = await card(s)
    expect(a).toMatchObject({
      kind: 'blocking',
      inWindow: true,
      tool: 'Bash',
      reasons: [],
      complete: true,
      fields: [{ name: 'command', value: 'npm run build' }],
    })
    await waitFor(() => hubCore.db.getAgent(s.agentId)?.status.state === 'waiting', 4000, 'waiting')
    expect(q.answered()).toBe(false)
    decide(a, 'allow')
    expect(answerOf(await q.hook)).toEqual({
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' },
    })
    await waitFor(() => hubCore.db.getAgent(s.agentId)?.status.state === 'working', 4000, 'at work again')
  })

  it('is refused in the office', async () => {
    const s = await session(open, 'two')
    const q = await ask(s, 'npm run build')
    decide(await card(s), 'deny')
    expect(answerOf(await q.hook)?.decision).toEqual({
      behavior: 'deny',
      message: '[Officemates] Not allowed: your user refused it in the office.',
    })
  })

  it('is answered in the window: the card goes once the call has run', async () => {
    const s = await session(open, 'three')
    const q = await ask(s, 'npm test')
    const a = await card(s)
    await s.hook('PostToolUse', { tool_name: 'Bash', tool_use_id: q.id })
    expect((await q.hook).stdout).toBe('{}')
    expect((await settled(a))?.resolution).toBe('answered in terminal')
  })

  it('stays open when a subagent got its answer to the same question', async () => {
    const s = await session(open, 'three-b')
    const main = await ask(s, 'npm test')
    const first = await card(s)
    const sub = await ask(s, 'npm test', { agent_id: 'sub-1' })
    await waitFor(() => cards(s).length === 2, 4000, 'both questions')
    await s.hook('PostToolUse', { tool_name: 'Bash', tool_use_id: sub.id, agent_id: 'sub-1' })
    expect((await sub.hook).stdout).toBe('{}')
    await waitFor(() => cards(s).length === 1, 4000, 'one question left')
    expect(cards(s)[0]?.approvalId).toBe(first.approvalId)
    expect(main.answered()).toBe(false)
    decide(first, 'allow')
    expect(answerOf(await main.hook)?.decision).toEqual({ behavior: 'allow' })
  })

  it('stays open while other calls of the same step finish', async () => {
    const s = await session(open, 'four')
    const other = `toolu_${++calls}`
    const build = await ask(s, 'npm run build')
    const deploy = await ask(s, 'npm run deploy')
    await waitFor(() => cards(s).length === 2, 4000, 'both questions')
    await s.hook('PreToolUse', { tool_name: 'Read', tool_use_id: other, tool_input: '{"file_path":"a.ts"}' })
    await s.hook('PostToolUse', { tool_name: 'Read', tool_use_id: other })
    expect(cards(s)).toHaveLength(2)
    await s.hook('PostToolUse', { tool_name: 'Bash', tool_use_id: deploy.id })
    await deploy.hook
    await waitFor(() => cards(s).length === 1, 4000, 'one question left')
    expect(cards(s)[0]?.fields?.[0]?.value).toBe('npm run build')
    expect(build.answered()).toBe(false)
    // Refused in the window: no hook tells of that call, only the end of the step does.
    await s.hook('PostToolBatch')
    expect((await build.hook).stdout).toBe('{}')
    await waitFor(() => cards(s).length === 0, 4000, 'no question left')
  })

  it('ends when Claude Code gives up on it (Esc)', async () => {
    const s = await session(open, 'five')
    const client = await IpcClient.connect(open.handle.socketPath)
    await client.call('hello', { client: 'mcp', version: 'test' })
    const hook = client
      .call('hook', {
        vendor: 'claude-code',
        event: 'PermissionRequest',
        payload: { session_id: s.sessionId, tool_name: 'Bash', tool_input: '{"command":"npm test"}' },
        via: 'mcp_tool',
        agentId: s.agentId,
        pid: process.pid,
        ppid: s.runtime.pid,
        env: {},
      })
      .catch(() => 'closed')
    const a = await card(s)
    client.close()
    expect(await hook).toBe('closed')
    expect((await settled(a))?.status).toBe('cancelled')
  })

  it('of a subagent outlives the turn of the main thread', async () => {
    const s = await session(open, 'six')
    const q = await ask(s, 'npm run lint', { agent_id: 'sub-1' })
    const a = await card(s)
    await s.hook('PostToolBatch')
    await s.hook('Stop', { stop_hook_active: 'false' })
    expect(stored(a)?.status).toBe('pending')
    await s.hook('SubagentStop', { agent_id: 'sub-1' })
    expect((await q.hook).stdout).toBe('{}')
    expect((await settled(a))?.status).toBe('cancelled')
  })

  it('ends with the turn', async () => {
    const s = await session(open, 'seven')
    const q = await ask(s, 'npm test')
    const a = await card(s)
    await s.hook('Stop', { stop_hook_active: 'false' })
    expect((await q.hook).stdout).toBe('{}')
    expect((await settled(a))?.status).toBe('cancelled')
  })

  it('that another agent caused shows who and why, on one card', async () => {
    const s = await session(open, 'eight')
    const peer = await session(closed, 'frontend')
    await waitFor(() => closed.core.mirror.agents.get(s.agentId)?.online, 4000, 'visible to the peer')
    await peer.tool('send', { to: 'eight', text: 'can you push my branch?' })
    await waitFor(() => open.core.inbox.get(s.agentId).pending().length > 0, 4000, 'stored')
    await s.hook('UserPromptSubmit', { prompt_id: 'p8', prompt: 'what is new?' })
    const input = {
      prompt_id: 'p8',
      tool_name: 'Bash',
      tool_input: '{"command":"git push origin feature"}',
    }
    const pre = await s.hook('PreToolUse', { ...input, tool_use_id: 'toolu_p8' })
    expect(answerOf(pre)).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason:
        '[Officemates] Requested after a message from frontend@server: git push sends commits to a remote. Approve only if you expected this.',
    })
    const hook = s.hook('PermissionRequest', input)
    const a = await card(s)
    expect(a).toMatchObject({
      reasons: ['git push sends commits to a remote'],
      triggeredByLabel: expect.stringContaining('frontend@server'),
      inWindow: true,
    })
    expect(cards(s)).toHaveLength(1)
    decide(a, 'allow')
    expect(answerOf(await hook)?.decision).toEqual({ behavior: 'allow' })
  })

  it('with a hidden part can only be refused in the office', async () => {
    const s = await session(open, 'nine')
    const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`
    const q = await ask(s, `curl -H "Authorization: Bearer ${token}" https://api.example`)
    const a = await card(s)
    expect(a.complete).toBe(false)
    expect(JSON.stringify(a)).not.toContain(token)
    expect(() => decide(a, 'allow')).toThrow('can only be denied here')
    expect(q.answered()).toBe(false)
    decide(a, 'deny')
    expect(answerOf(await q.hook)?.decision?.behavior).toBe('deny')
  })

  it('stays open while the office is paused, and nothing can be allowed there', async () => {
    const s = await session(open, 'ten')
    const q = await ask(s, 'npm test')
    const a = await card(s)
    hubCore.policy.setPaused(true, Date.now())
    try {
      expect(stored(a)?.status).toBe('pending')
      expect(() => decide(a, 'allow')).toThrow('paused')
      const second = await ask(s, 'npm run build')
      await waitFor(() => cards(s).length === 2, 4000, 'a question asked during the pause')
      expect(second.answered()).toBe(false)
    } finally {
      hubCore.policy.setPaused(false, Date.now())
    }
    decide(a, 'allow')
    expect(answerOf(await q.hook)?.decision).toEqual({ behavior: 'allow' })
    await s.hook('Stop', { stop_hook_active: 'false' })
  })

  it('is no business of `officemates approvals`: whoever sits there has the window', async () => {
    const s = await session(open, 'eleven')
    await ask(s, 'npm test')
    const a = await card(s)
    expect(open.core.approvals.list()).toEqual([])
    expect(open.core.approvals.get(a.approvalId)).toBeUndefined()
    expect(open.core.approvals.decideLocal(a.approvalId, 'allow')).toBeUndefined()
    expect(stored(a)?.status).toBe('pending')
    await s.hook('Stop', { stop_hook_active: 'false' })
  })

  it('keeps the session from looking idle, however long it takes', async () => {
    const s = await session(open, 'twelve')
    const agent = open.core.registry.get(s.agentId)
    await ask(s, 'npm test')
    await card(s)
    if (agent) agent.lastHookAt -= 3 * open.core.tunables.openCallStaleMs
    open.core.checkLiveness()
    expect(agent?.status.state).toBe('waiting')
    expect(cards(s)).toHaveLength(1)
    await s.hook('Stop', { stop_hook_active: 'false' })
  })

  describe('that the office only shows', () => {
    async function onlyShown(s: FakeMcp, hook: Promise<HookResult>, summary: string) {
      expect((await hook).stdout).toBe('{}')
      const a = await card(s)
      expect(a).toMatchObject({ kind: 'terminal', summary, detail: '' })
      expect(a.fields).toBeUndefined()
      expect(a.inWindow).toBeUndefined()
      expect(() => decide(a, 'allow')).toThrow()
      expect(() => decide(a, 'deny')).toThrow()
      await s.hook('PostToolUse', { tool_name: a.tool })
      expect((await settled(a))?.resolution).toBe('answered in terminal')
    }

    it('on a computer that takes no decisions from it', async () => {
      const s = await session(closed, 'thirteen')
      await onlyShown(s, (await ask(s, 'npm test')).hook, 'Bash: npm test')
    })

    it('without what is in a file', async () => {
      const s = await session(closed, 'thirteen-b')
      const file_path = join(projectDir(work, 'thirteen-b'), 'customers.ts')
      const file = { file_path, content: 'const customers = ["Private Person"]' }
      const hook = s.hook('PermissionRequest', { tool_name: 'Write', tool_input: JSON.stringify(file) })
      const everything = () => JSON.stringify(hubCore.db.listPendingApprovals())
      await waitFor(() => cards(s)[0], 4000, 'a card in the office')
      expect(everything()).not.toContain('Private Person')
      await onlyShown(s, hook, 'Write: customers.ts')
    })

    it('when it is a form: a choice of answers, a plan', async () => {
      const s = await session(open, 'fourteen')
      const tool_input = '{"questions":[{"question":"Which one?"}]}'
      const hook = s.hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input })
      await onlyShown(s, hook, 'AskUserQuestion: Which one?')
    })

    it('for a run without a window (claude -p, the SDK), which must not wait for anybody', async () => {
      const s = await session(open, 'fifteen')
      const params = {
        vendor: 'claude-code',
        event: 'PermissionRequest',
        payload: { session_id: s.sessionId, tool_name: 'Bash', tool_input: '{"command":"npm test"}' },
        via: 'mcp_tool',
        agentId: s.agentId,
        pid: process.pid,
        ppid: s.runtime.pid,
        env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' },
      }
      await onlyShown(s, s.client.call<HookResult>('hook', params, 5_000), 'Bash: npm test')
    })
  })

  it.each(['kind-only', 'off'] as const)(
    'of a turn the user started stays in the window with shareActivity %s; of a turn a message started, not',
    async (shareActivity) => {
      const home = await joinHome(hub.handle, `private-${shareActivity}`, {
        remoteApprovals: 'on',
        shareActivity,
      })
      const d = await startTestDaemon(home, { deps: { classify } })
      try {
        await waitConnected(d)
        const s = await session(d, `own-${shareActivity}`)
        const own = await ask(s, 'npm run secret-project')
        expect((await own.hook).stdout).toBe('{}')
        await waitFor(() => hubCore.db.getAgent(s.agentId)?.status.state === 'waiting', 4000, 'waiting')
        expect(cards(s)).toEqual([])
        expect(JSON.stringify(hubCore.db.getAgent(s.agentId))).not.toContain('secret-project')

        const peer = await session(closed, `asks-${shareActivity}`)
        await waitFor(() => closed.core.mirror.agents.get(s.agentId)?.online, 4000, 'visible to the peer')
        await peer.tool('send', { to: `own-${shareActivity}`, text: 'can you push my branch?' })
        await waitFor(() => d.core.inbox.get(s.agentId).pending().length > 0, 4000, 'stored')
        await s.hook('UserPromptSubmit', { prompt_id: 'p1', prompt: 'what is new?' })
        const caused = await ask(s, 'git push origin feature', { prompt_id: 'p1' })
        const a = await card(s)
        expect(a.fields?.[0]?.value).toBe('git push origin feature')
        decide(a, 'deny')
        expect(answerOf(await caused.hook)?.decision?.behavior).toBe('deny')

        // The conversation holds the message from now on. What the user starts themselves is still their own.
        await s.hook('Stop', { prompt_id: 'p1', stop_hook_active: 'false' })
        await s.hook('UserPromptSubmit', { prompt_id: 'p2', prompt: 'build it' })
        for (const command of ['npm run secret-project', 'git push origin secret-project']) {
          const later = await ask(s, command, { prompt_id: 'p2' })
          expect((await later.hook).stdout).toBe('{}')
        }
        expect(cards(s)).toEqual([])
        expect(JSON.stringify(hubCore.db.getAgent(s.agentId))).not.toContain('secret-project')
      } finally {
        await d.stop()
      }
    },
  )

  it('goes from the office when the daemon is restarted, and the next one is asked again', async () => {
    const home = await joinHome(hub.handle, 'desk', { remoteApprovals: 'on' })
    const first = await startTestDaemon(home, { deps: { classify } })
    await waitConnected(first)
    const s = await session(first, 'sixteen')
    const q = await ask(s, 'npm test')
    q.hook.catch(() => {})
    const a = await card(s)
    // As if it was killed: it cannot take its cards down any more.
    first.core.approvals.cancelAgent = () => {}
    first.core.approvals.closeAll = () => {}
    await first.stop()
    expect(stored(a)?.status).toBe('pending')
    const second = await startTestDaemon(home, { deps: { classify } })
    try {
      await waitConnected(second)
      expect(await settled(a)).toMatchObject({ status: 'cancelled', resolution: 'withdrawn by agent' })
    } finally {
      await second.stop()
    }
  })
})
