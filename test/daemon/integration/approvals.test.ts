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

// Risky = anything that mentions "push"; everything else is a harmless read.
const classify = (call: { toolName: string; input: Record<string, unknown> }): Classification => {
  const cmd = typeof call.input.command === 'string' ? call.input.command : ''
  return /push/.test(cmd)
    ? { category: 'exec', risky: true, reasons: ['git push sends commits to a remote'] }
    : { category: 'read', risky: false, reasons: [] }
}

const out = (r: HookResult) =>
  JSON.parse(r.stdout ?? '{}') as {
    hookSpecificOutput?: {
      permissionDecision?: string
      permissionDecisionReason?: string
      decision?: { behavior: string; message?: string }
    }
  }

describe('approvals', () => {
  let hub: TestHub
  let hubCore: HubCore
  let mac: TestDaemon
  let srv: TestDaemon
  let peer: FakeMcp
  let runner: FakeMcp
  let resident: FakeMcp
  let human: FakeMcp
  const work = tempDir('omw-')

  beforeAll(async () => {
    hub = await startTestHub()
    hubCore = hub.handle.core as HubCore
    mac = await startTestDaemon(await joinHome(hub.handle, 'mac'), { deps: { classify } })
    // These tests cover the office deciding: that needs policy.remoteApprovals on (the default is off; see
    // test/daemon/integration/local-safety.test.ts for decisions on the machine itself).
    srv = await startTestDaemon(await joinHome(hub.handle, 'server', { remoteApprovals: 'on' }), {
      deps: { classify },
    })
    await waitConnected(mac)
    await waitConnected(srv)
    peer = await FakeMcp.connect(mac, { cwd: projectDir(work, 'frontend') })
    // The resident runner registers the agent; the claude it spawns binds its MCP server by id.
    runner = await FakeMcp.connect(srv, {
      cwd: projectDir(work, 'ops'),
      client: 'resident',
      nameHint: 'ops-bot',
    })
    resident = await FakeMcp.connect(srv, { cwd: projectDir(work, 'ops'), agentId: runner.agentId })
    human = await FakeMcp.connect(srv, { cwd: projectDir(work, 'backend') })
    await waitFor(() => mac.core.mirror.agents.get(resident.agentId)?.online, 4000, 'resident visible')
  })

  afterAll(async () => {
    for (const m of [peer, runner, resident, human]) m?.stop()
    await mac?.stop()
    await srv?.stop()
    await hub?.stop()
  })

  const pendingApproval = (agentId: string, kind: Approval['kind']) =>
    hubCore.db.listPendingApprovals().find((a) => a.agentId === agentId && a.kind === kind)

  async function residentTurn(text: string, promptId: string): Promise<string> {
    await peer.tool('send', { to: 'ops-bot', text })
    const client = await IpcClient.connect(srv.handle.socketPath)
    const woke = await client.call<{ messages: { id: string; text: string }[]; text: string }>(
      'resident.wait',
      { agentId: resident.agentId, timeoutMs: 5000 },
      8000,
    )
    client.close()
    expect(woke.messages.map((m) => m.text)).toEqual([text])
    await resident.hook('UserPromptSubmit', { prompt_id: promptId, prompt: woke.text })
    return woke.messages[0]?.id ?? ''
  }

  it('registers the resident in resident mode', () => {
    expect(resident.handle).toBe('ops-bot@server')
    expect(srv.core.registry.get(resident.agentId)?.mode).toBe('resident')
    expect(hubCore.db.getAgent(resident.agentId)?.mode).toBe('resident')
  })

  it('resident PreToolUse holds a risky call for a blocking approval; the operator allows it', async () => {
    const triggeredBy = await residentTurn('please push the hotfix', 'r1')
    const hold = resident.hook('PreToolUse', {
      prompt_id: 'r1',
      tool_name: 'Bash',
      tool_input: '{"command":"git push origin hotfix"}',
    })
    const approval = await waitFor(
      () => pendingApproval(resident.agentId, 'blocking'),
      4000,
      'blocking approval at the hub',
    )
    expect(approval).toMatchObject({
      tool: 'Bash',
      summary: 'Bash: git push origin hotfix',
      reasons: ['git push sends commits to a remote'],
      triggeredBy,
      triggeredByLabel: expect.stringContaining('@'),
      status: 'pending',
      fields: [
        { name: 'command', value: 'git push origin hotfix', length: 22, truncated: false, redacted: false },
      ],
      complete: true,
      inputSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    await waitFor(
      () => hubCore.db.getAgent(resident.agentId)?.status.state === 'waiting',
      4000,
      'waiting at hub',
    )
    hubCore.approvals.decide(approval.approvalId, 'allow', Date.now())
    const r = await hold
    expect(out(r).hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: '[Officemates] The operator approved this.',
    })
  })

  it('a request with a hidden part can only be denied in the office', async () => {
    await residentTurn('please push to the mirror', 'r1b')
    const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`
    const hold = resident.hook('PreToolUse', {
      prompt_id: 'r1b',
      tool_name: 'Bash',
      tool_input: JSON.stringify({ command: `git push https://x:${token}@mirror.example/ops.git` }),
    })
    const approval = await waitFor(() => pendingApproval(resident.agentId, 'blocking'), 4000, 'approval')
    expect(approval.complete).toBe(false)
    expect(approval.fields?.[0]).toMatchObject({ name: 'command', redacted: true })
    expect(JSON.stringify(approval)).not.toContain(token)
    expect(() => hubCore.approvals.decide(approval.approvalId, 'allow', Date.now())).toThrow(
      'can only be denied here',
    )
    hubCore.approvals.decide(approval.approvalId, 'deny', Date.now())
    expect(out(await hold).hookSpecificOutput?.permissionDecision).toBe('deny')
  })

  it('a refused approval denies the call with a reason the agent can read', async () => {
    await residentTurn('push again please', 'r2')
    const hold = resident.hook('PreToolUse', {
      prompt_id: 'r2',
      tool_name: 'Bash',
      command: 'git push --force',
    })
    const approval = await waitFor(() => pendingApproval(resident.agentId, 'blocking'), 4000, 'approval')
    hubCore.approvals.decide(approval.approvalId, 'deny', Date.now())
    const reason = out(await hold).hookSpecificOutput?.permissionDecisionReason ?? ''
    expect(out(await hold).hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(reason).toBe(
      '[Officemates] Not run: the operator refused it. It was requested after a message from frontend@mac (git push sends commits to a remote).',
    )
  })

  it('an expired approval counts as a denial', async () => {
    await residentTurn('one more push', 'r3')
    const hold = resident.hook('PreToolUse', { prompt_id: 'r3', tool_name: 'Bash', command: 'git push' })
    const approval = await waitFor(() => pendingApproval(resident.agentId, 'blocking'), 4000, 'approval')
    hubCore.approvals.expire(approval.expiresAt + 1)
    expect(out(await hold).hookSpecificOutput?.permissionDecisionReason).toContain(
      'nobody approved it in time',
    )
  })

  it('resident PermissionRequest allows harmless calls and holds risky ones', async () => {
    await residentTurn('look at the logs and push', 'r4')
    const allow = await resident.hook('PermissionRequest', {
      prompt_id: 'r4',
      tool_name: 'Bash',
      command: 'tail app.log',
    })
    expect(out(allow).hookSpecificOutput).toEqual({
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' },
    })
    const hold = resident.hook('PermissionRequest', {
      prompt_id: 'r4',
      tool_name: 'Bash',
      tool_input: '{"command":"git push"}',
    })
    const approval = await waitFor(() => pendingApproval(resident.agentId, 'blocking'), 4000, 'approval')
    hubCore.approvals.decide(approval.approvalId, 'allow', Date.now())
    expect(out(await hold).hookSpecificOutput?.decision).toEqual({ behavior: 'allow' })
  })

  it('a resident whose hook goes away withdraws its approval', async () => {
    await residentTurn('push it now', 'r5')
    const client = await IpcClient.connect(srv.handle.socketPath)
    const pending = client
      .call(
        'hook',
        {
          vendor: 'claude-code',
          event: 'PreToolUse',
          payload: {
            session_id: resident.sessionId,
            prompt_id: 'r5',
            tool_name: 'Bash',
            command: 'git push',
          },
          via: 'mcp_tool',
          agentId: resident.agentId,
          pid: process.pid,
          ppid: resident.runtime.pid,
          env: {},
        },
        0,
      )
      .catch(() => 'closed')
    const approval = await waitFor(() => pendingApproval(resident.agentId, 'blocking'), 4000, 'approval')
    client.close()
    expect(await pending).toBe('closed')
    await waitFor(
      () => hubCore.db.getApproval(approval.approvalId)?.status === 'cancelled',
      4000,
      'cancelled at hub',
    )
  })

  it('the machine floor caps hub levels', async () => {
    hubCore.policy.setAgentLevel(human.agentId, 'trusted')
    await waitFor(() => srv.core.mirror.agents.get(human.agentId)?.level === 'trusted', 4000, 'level update')
    expect((await human.tool('whoami')).text).toContain(
      'Level: collaborate (this machine allows up to collaborate).',
    )
    hubCore.policy.setAgentLevel(human.agentId, 'observe')
    await waitFor(() => srv.core.mirror.agents.get(human.agentId)?.level === 'observe', 4000, 'level update')
    expect((await human.tool('whoami')).text).toContain('Level: observe')
  })

  it('a paused hub never continues a Stop', async () => {
    hubCore.messaging.operatorSay({ kind: 'agent', agentId: human.agentId }, 'status please', Date.now())
    await waitFor(
      () => srv.core.inbox.get(human.agentId).pending().length > 0,
      4000,
      'operator message arrives',
    )
    hubCore.policy.setPaused(true, Date.now())
    await waitFor(() => srv.core.mirror.policy.paused, 4000, 'pause reached the daemon')
    expect((await human.hook('Stop', { stop_hook_active: 'false' })).stdout).toBe('{}')
    hubCore.policy.setPaused(false, Date.now())
    await waitFor(() => !srv.core.mirror.policy.paused, 4000, 'resumed')
  })
})
