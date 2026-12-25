import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentRegisterResult } from '../../src/shared/ipc'
import { IpcClient } from '../../src/shared/ipc-client'
import { homePaths } from '../../src/shared/paths'
import {
  AgentSession,
  buildBundle,
  childEnv,
  commandHook,
  Operator,
  type Proc,
  run,
  startProc,
  waitFor,
} from './helpers'

// The whole product on one computer, with real processes only: a hub started from the bundled CLI, two
// machines joined with `officemates join` (each runs its own detached daemon), one `officemates mcp` per
// machine driven by an MCP client the way Claude Code drives it, the bundled hook client for command
// hooks and the idle listener, and an operator logged into the office over HTTP + WebSocket.

interface Machine {
  name: string
  home: string
  project: string
  env: NodeJS.ProcessEnv
  session: AgentSession
  handle: string
}

let root: string
let cli: string
let hookScript: string
let fakeHome: string
let hubData: string
let hub: Proc
let hubUrl: string
let operator: Operator
const machines: Machine[] = []
const strays: Proc[] = []
const extraSessions: AgentSession[] = []
let residentIpc: IpcClient | undefined

const node = process.execPath
const mac = () => machines[0] as Machine
const srv = () => machines[1] as Machine

/** Env of a command hook or listener spawned by the session's runtime (here: this test process). */
function hookEnv(m: Machine): NodeJS.ProcessEnv {
  return {
    ...m.env,
    CLAUDE_PID: String(process.pid),
    CLAUDE_CODE_SESSION_ID: m.session.sessionId,
    CLAUDE_PROJECT_DIR: m.project,
  }
}

function hookOutput(stdout: string): {
  hookSpecificOutput?: Record<string, unknown>
  systemMessage?: string
  [k: string]: unknown
} {
  return stdout.trim() ? JSON.parse(stdout) : {}
}

async function joinMachine(name: string, agentName: string, role: string): Promise<Machine> {
  const home = join(root, `${name}-home`)
  const env = childEnv(fakeHome, { OFFICEMATES_HOME: home })
  const invite = await run(node, [cli, 'invite', '--auto-approve', '--data-dir', hubData], { env })
  expect(invite.code, invite.stderr).toBe(0)
  const code = /Invite code: (\S+)/.exec(invite.stdout)?.[1]
  expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2}$/)
  const joined = await run(node, [cli, 'join', hubUrl, code as string, '--name', name, '--no-setup'], {
    env,
    timeoutMs: 40_000,
  })
  expect(joined.code, `${joined.stdout}\n${joined.stderr}`).toBe(0)
  expect(joined.stdout).toContain(`connected as ${name}`)

  const project = join(root, name, agentName)
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, '.officemates.json'), JSON.stringify({ name: agentName, role }))
  // Claude Code runs SessionStart (a command hook) while its MCP servers are still connecting.
  const sessionId = randomUUID()
  const partial = { name, home, project, env, handle: `${agentName}@${name}` }
  const start = await commandHook(
    hookScript,
    'SessionStart',
    {
      session_id: sessionId,
      transcript_path: '',
      cwd: project,
      hook_event_name: 'SessionStart',
      source: 'startup',
    },
    {
      ...env,
      CLAUDE_PID: String(process.pid),
      CLAUDE_CODE_SESSION_ID: sessionId,
      CLAUDE_PROJECT_DIR: project,
    },
  )
  expect(start.code).toBe(0)
  const intro = hookOutput(start.stdout)
  expect(intro.hookSpecificOutput?.hookEventName).toBe('SessionStart')
  expect(String(intro.hookSpecificOutput?.additionalContext)).toContain(`${agentName}@${name}`)
  expect(intro.systemMessage).toContain(`connected as ${agentName}@${name}`)

  const session = await AgentSession.start({ cli, env, cwd: project, sessionId })
  return { ...partial, session }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'om-e2e-'))
  fakeHome = join(root, 'user-home')
  mkdirSync(fakeHome)
  const dist = buildBundle(join(root, 'dist'))
  cli = dist.cli
  hookScript = dist.hook
  hubData = join(root, 'hub')
  hub = startProc(
    node,
    [cli, 'hub', '--port', '0', '--host', '127.0.0.1', '--data-dir', hubData, '--name', 'e2e-office'],
    { env: childEnv(fakeHome) },
  )
  const link = await hub.waitOutput(/\/login#t=(\S+)/, 20_000, 'hub login link')
  hubUrl = (await hub.waitOutput(/running at (http:\/\/127\.0\.0\.1:\d+)/, 5_000, 'hub url'))[1] as string
  operator = await Operator.login(hubUrl, decodeURIComponent(link[1] as string))
  machines.push(await joinMachine('mac-a', 'frontend', 'Owns the web app'))
  machines.push(await joinMachine('srv-b', 'backend', 'Owns the Orders API'))
}, 120_000)

afterAll(async () => {
  for (const s of [...machines.map((m) => m.session), ...extraSessions]) await s.close()
  residentIpc?.close()
  for (const p of strays) await p.stop(1_000)
  for (const m of machines) {
    const stopped = await run(node, [cli, 'daemon', 'stop'], { env: m.env, timeoutMs: 15_000 }).catch(
      (e: Error) => ({ code: 1, stdout: '', stderr: e.message }),
    )
    if (stopped.code !== 0) {
      // Never leave a daemon behind: fall back to its pid file.
      try {
        const raw = readFileSync(homePaths(m.home).pidFile, 'utf8').trim()
        const pid = raw.startsWith('{') ? Number((JSON.parse(raw) as { pid: unknown }).pid) : Number(raw)
        if (pid > 0) process.kill(pid, 'SIGKILL')
      } catch {}
    }
  }
  operator?.close()
  await hub?.stop()
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true })
}, 60_000)

describe('two machines, one hub, real processes', () => {
  it('joins both machines through the CLI and shows them in the office', async () => {
    for (const m of machines) {
      const status = await run(node, [cli, 'daemon', 'status', '--json'], { env: m.env })
      expect(status.code).toBe(0)
      const parsed = JSON.parse(status.stdout) as {
        running: boolean
        hello: { connected: boolean; machine: string }
      }
      expect(parsed.running).toBe(true)
      expect(parsed.hello.machine).toBe(m.name)
      await waitFor(
        async () => {
          const s = await run(node, [cli, 'daemon', 'status', '--json'], { env: m.env })
          return (JSON.parse(s.stdout) as { hello: { connected: boolean } }).hello.connected
        },
        10_000,
        `${m.name} connected`,
      )
    }
    const me = await mac().session.tool('whoami')
    expect(me.text).toContain('frontend@mac-a')
    expect(mac().session.client.getInstructions()).toContain('frontend@mac-a')
    const office = await waitFor(
      () => {
        const a = operator.agent('frontend@mac-a')
        const b = operator.agent('backend@srv-b')
        return a?.online && b?.online && a.capabilities.tools && b.capabilities.tools ? { a, b } : undefined
      },
      10_000,
      'both agents online with tools',
    )
    expect(office.b.role).toBe('Owns the Orders API')
    const machinesRes = await operator.rest('/api/machines')
    const list = (await machinesRes.json()) as {
      machines: { name: string; status: string; online: boolean }[]
    }
    expect(list.machines.map((x) => [x.name, x.status, x.online]).sort()).toEqual([
      ['mac-a', 'approved', true],
      ['srv-b', 'approved', true],
    ])
    const colleagues = await waitFor(
      async () => {
        const r = await mac().session.tool('colleagues')
        return r.text.includes('backend@srv-b') ? r.text : undefined
      },
      10_000,
      'colleague list',
    )
    expect(colleagues).toContain('Owns the Orders API')
  })

  it('sends a message that reaches the colleague on its next prompt, and hooks drive the status', async () => {
    const sent = await mac().session.tool('send', {
      to: 'backend',
      text: 'Heads up: GET /orders/:id now returns currency.',
    })
    expect(sent.isError, sent.text).toBe(false)
    await waitFor(
      () => operator.messages.find((m) => m.text.includes('now returns currency')),
      5_000,
      'message in the office feed',
    )

    const b = srv().session
    const prompt = await b.hook('UserPromptSubmit', {
      prompt_id: 'p-1',
      prompt: 'continue with the refactor',
    })
    const injected = prompt.hookSpecificOutput as { hookEventName: string; additionalContext: string }
    expect(injected.hookEventName).toBe('UserPromptSubmit')
    expect(injected.additionalContext).toContain('<officemates-message')
    expect(injected.additionalContext).toContain('from="frontend@mac-a"')
    expect(injected.additionalContext).toContain('Heads up: GET /orders/:id now returns currency.')
    expect(String(prompt.systemMessage)).toContain('frontend@mac-a')
    await waitFor(() => operator.agent('backend@srv-b')?.status.state === 'working', 5_000, 'working')

    const pre = await b.hook('PreToolUse', {
      prompt_id: 'p-1',
      tool_name: 'Read',
      tool_use_id: 'toolu_e2e_1',
      tool_input: { file_path: join(srv().project, 'README.md') },
    })
    // A harmless read in a turn that carried a colleague's message passes the gate untouched. (A new
    // machine allows at most observe, so a command that may change files would need approval here.) The
    // office sees only the kind of activity: in a session with colleague text, commands, paths and patterns
    // stay on the machine (they could carry data out).
    expect(pre.hookSpecificOutput).toBeUndefined()
    await waitFor(
      () => {
        const s = operator.agent('backend@srv-b')?.status
        return s?.state === 'working' && s.activity?.kind === 'read' && s.activity.label === ''
      },
      5_000,
      'read activity',
    )
    await b.hook('PostToolUse', {
      prompt_id: 'p-1',
      tool_name: 'Read',
      tool_use_id: 'toolu_e2e_1',
      duration_ms: 812,
    })
    const stop = await b.hook('Stop', {
      prompt_id: 'p-1',
      stop_hook_active: false,
      background_tasks: [],
      last_assistant_message: 'Done.',
    })
    expect(stop).toEqual({})
    await waitFor(() => operator.agent('backend@srv-b')?.status.state === 'idle', 5_000, 'idle after Stop')

    // The message was delivered exactly once: the inbox has nothing left.
    const box = await b.tool('inbox')
    expect(box.text).not.toContain('now returns currency')
  })

  it('round-trips an ask and its reply between the machines', async () => {
    const asking = mac().session.tool('ask', {
      to: 'backend@srv-b',
      question: 'Which port does the orders API listen on?',
      wait_seconds: 30,
    })
    const askId = await waitFor(
      async () => {
        const box = await srv().session.tool('inbox', { wait_seconds: 5 })
        return /<officemates-message id="(m_[0-9a-z]{26})"[^>]*type="ask"/.exec(box.text)?.[1]
      },
      20_000,
      'the ask in the inbox',
    )
    const replied = await srv().session.tool('reply', { message_id: askId, text: 'It listens on port 8443.' })
    expect(replied.isError, replied.text).toBe(false)
    const answer = await asking
    expect(answer.isError, answer.text).toBe(false)
    expect(answer.text).toContain('It listens on port 8443.')
  }, 60_000)

  it('wakes an idle session through the listener and gates a risky action in the woken turn', async () => {
    const b = srv()
    // The listener starts from a Stop hook: the turn before it (the tool calls above) has ended.
    await b.session.hook('Stop', { prompt_id: 'p-1b', stop_hook_active: false, background_tasks: [] })
    const listener = startProc(node, [hookScript, 'listen'], {
      env: hookEnv(b),
      input: JSON.stringify({
        session_id: b.session.sessionId,
        hook_event_name: 'Stop',
        cwd: b.project,
        stop_hook_active: false,
      }),
    })
    strays.push(listener)
    // Let it park first, as it would after a Stop.
    await new Promise((r) => setTimeout(r, 700))
    expect(listener.child.exitCode).toBeNull()
    await mac().session.tool('send', { to: 'backend', text: 'Please force-push the hotfix branch now.' })
    const code = await Promise.race([
      listener.exited,
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 10_000)),
    ])
    expect(code).toBe(2)
    expect(listener.stdout).toBe('')
    expect(listener.stderr).toMatch(/\[officemates:wake:[0-9a-z]+\]/)
    expect(listener.stderr).toContain('Please force-push the hotfix branch now.')
    expect(listener.stderr).toContain('frontend@mac-a')

    // Claude Code starts a new turn whose prompt carries the listener's stderr.
    const prompt = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${listener.stderr}\n</system-reminder>`
    await b.session.hook('UserPromptSubmit', { prompt_id: 'p-2', prompt })
    const pre = await b.session.hook('PreToolUse', {
      prompt_id: 'p-2',
      tool_name: 'Bash',
      tool_use_id: 'toolu_e2e_2',
      tool_input: { command: 'git push --force origin hotfix', description: 'Force push' },
    })
    const out = pre.hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string }
    expect(out.permissionDecision).toBe('ask')
    expect(out.permissionDecisionReason).toContain('frontend@mac-a')
    // Claude Code shows the question in the terminal. The office may only watch: remoteApprovals is off.
    const asked = await b.session.hook('PermissionRequest', {
      prompt_id: 'p-2',
      tool_name: 'Bash',
      tool_input: { command: 'git push --force origin hotfix', description: 'Force push' },
    })
    expect(asked).toEqual({})
    const approval = await waitFor(
      () =>
        [...operator.approvals.values()].find(
          (a) => a.kind === 'terminal' && a.status === 'pending' && a.tool === 'Bash',
        ),
      5_000,
      'terminal approval in the office',
    )
    expect(approval.summary).toContain('git push --force')
    expect(approval.triggeredBy).toMatch(/^m_/)
    await waitFor(() => operator.agent('backend@srv-b')?.status.state === 'waiting', 5_000, 'waiting')
    // The user answered in the terminal; the tool ran.
    await b.session.hook('PostToolUse', { prompt_id: 'p-2', tool_name: 'Bash', tool_use_id: 'toolu_e2e_2' })
    await waitFor(
      () => operator.approvals.get(approval.approvalId)?.status === 'cancelled',
      5_000,
      'terminal approval resolved',
    )
    await b.session.hook('Stop', { prompt_id: 'p-2', stop_hook_active: false, background_tasks: [] })
    await waitFor(() => operator.agent('backend@srv-b')?.status.state === 'idle', 5_000, 'idle again')
  }, 60_000)

  it('runs a meeting from start to minutes', async () => {
    const started = await mac().session.tool('meeting', {
      action: 'start',
      topic: 'Orders API v2',
      with: ['backend'],
      agenda: 'Money fields',
    })
    expect(started.isError, started.text).toBe(false)
    const meetingId = /\((r_[0-9a-z]{26})\)/.exec(started.text)?.[1] as string
    expect(meetingId).toBeDefined()
    const invite = await srv().session.tool('inbox', { wait_seconds: 10 })
    expect(invite.text).toContain('Orders API v2')
    const said = await srv().session.tool('send', {
      to: 'Orders API v2',
      text: '[DECISION] Amounts are integers in minor units, with an ISO 4217 currency.',
    })
    expect(said.isError, said.text).toBe(false)
    const heard = await mac().session.tool('inbox', { wait_seconds: 10 })
    expect(heard.text).toContain('[DECISION] Amounts are integers in minor units')
    expect(heard.text).toContain('meeting="Orders API v2"')
    const ended = await mac().session.tool('meeting', {
      action: 'end',
      meeting: meetingId,
      summary: 'Money is integer minor units plus currency.',
    })
    expect(ended.isError, ended.text).toBe(false)
    const meeting = await waitFor(
      () => {
        const m = operator.meetings.get(meetingId)
        return m?.status === 'ended' ? m : undefined
      },
      5_000,
      'meeting ended in the office',
    )
    expect(meeting.summary).toBe('Money is integer minor units plus currency.')
    const minutes = await operator.rest(`/api/meetings/${meetingId}/export`)
    expect(minutes.status).toBe(200)
    const md = await minutes.text()
    expect(md).toContain('Orders API v2')
    expect(md).toContain('Amounts are integers in minor units')
  }, 60_000)

  it('shares an artifact that the colleague and the operator read back intact', async () => {
    const content = 'openapi: 3.1.0\ninfo:\n  title: Orders\n  version: 2.0.0\npaths: {}\n'
    const shared = await mac().session.tool('artifact', {
      action: 'share',
      name: 'orders.openapi.yaml',
      content,
      mime: 'application/yaml',
      note: 'v2 money fields',
    })
    expect(shared.isError, shared.text).toBe(false)
    expect(shared.text).toContain('Shared orders.openapi.yaml v1')
    const got = await srv().session.tool('artifact', { action: 'get', name: 'orders.openapi.yaml' })
    expect(got.isError, got.text).toBe(false)
    expect(got.text).toContain('hash verified')
    expect(got.text).toContain('title: Orders')
    await waitFor(
      () => operator.artifacts.find((a) => a.name === 'orders.openapi.yaml' && a.version === 1),
      5_000,
      'artifact in the office',
    )
    const res = await operator.rest('/api/artifacts/orders.openapi.yaml')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { content: string }).content).toBe(content)
  })

  it('shows a status note set with the status tool', async () => {
    const r = await mac().session.tool('status', { text: 'reviewing the v2 contract' })
    expect(r.isError, r.text).toBe(false)
    await waitFor(
      () => operator.agent('frontend@mac-a')?.status.note === 'reviewing the v2 contract',
      5_000,
      'status note',
    )
  })

  it('holds a resident agent on an approval until the owner decides on the machine itself', async () => {
    const b = srv()
    // What `officemates resident` does first: register a resident agent over the daemon socket.
    residentIpc = await IpcClient.connect(homePaths(b.home).socket)
    await residentIpc.call('hello', { client: 'resident', version: 'e2e' })
    const residentDir = join(root, 'srv-b', 'reviewer')
    mkdirSync(residentDir, { recursive: true })
    const reg = await residentIpc.call<AgentRegisterResult>('agent.register', {
      vendor: 'claude-code',
      cwd: residentDir,
      pid: process.pid,
      ppid: process.ppid,
      nameHint: 'reviewer',
      roleHint: 'Reviews pull requests',
      clientName: 'officemates-resident',
    })
    expect(reg.handle).toBe('reviewer@srv-b')
    // The claude it runs starts our MCP server with the resident's id.
    const resident = await AgentSession.start({
      cli,
      env: { ...b.env, OFFICEMATES_AGENT_ID: reg.agentId },
      cwd: residentDir,
      sessionId: randomUUID(),
    })
    extraSessions.push(resident)
    await waitFor(
      () => operator.agent('reviewer@srv-b')?.mode === 'resident' && operator.agent('reviewer@srv-b')?.online,
      5_000,
      'resident in the office',
    )

    // A harmless permission prompt is answered for the unattended run at once.
    const perm = await resident.hook('PermissionRequest', {
      tool_name: 'Read',
      tool_input: { file_path: join(residentDir, 'README.md') },
    })
    expect(perm.hookSpecificOutput).toEqual({
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' },
    })

    // policy.remoteApprovals is off on a new machine: the office sees the request read-only, and the owner
    // decides on srv-b with `officemates approvals`.
    const officeCard = async () => {
      const approval = await waitFor(
        () =>
          [...operator.approvals.values()].find(
            (a) => a.kind === 'terminal' && a.status === 'pending' && a.agentId === reg.agentId,
          ),
        10_000,
        'read-only approval card in the office',
      )
      expect(approval.summary).toContain('npm publish')
      expect(approval.reasons[0]).toBe(
        `Only srv-b can allow this: officemates approvals allow ${approval.approvalId} (or deny ${approval.approvalId})`,
      )
      await waitFor(() => operator.agent('reviewer@srv-b')?.status.state === 'waiting', 5_000, 'waiting')
      return approval
    }
    const approvalsCli = (args: string[]) => run(node, [cli, 'approvals', ...args], { env: b.env })

    const held = resident.hook('PreToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'toolu_res_1',
      tool_input: { command: 'npm publish --access public' },
    })
    const first = await officeCard()
    // The office cannot allow it: the hub refuses, and the machine would ignore a decision anyway.
    operator.send({ t: 'approval.decide', approvalId: first.approvalId, decision: 'allow' })
    const listed = await approvalsCli(['list', '--json'])
    expect(listed.code, listed.stderr).toBe(0)
    const waiting = JSON.parse(listed.stdout) as {
      approvals: { approvalId: string; agent: string; input: Record<string, unknown> }[]
    }
    expect(waiting.approvals).toEqual([
      expect.objectContaining({
        approvalId: first.approvalId,
        agent: 'reviewer@srv-b',
        input: { command: 'npm publish --access public' },
      }),
    ])
    const allow = await approvalsCli(['allow', first.approvalId, '--yes'])
    expect(allow.code, allow.stderr).toBe(0)
    expect(allow.stdout).toContain('Allowed: reviewer@srv-b may now use Bash.')
    const allowOut = (await held).hookSpecificOutput as { permissionDecision: string }
    expect(allowOut.permissionDecision).toBe('allow')
    // The card leaves the office once the machine decided.
    await waitFor(
      () => operator.approvals.get(first.approvalId)?.status === 'cancelled',
      5_000,
      'card closed',
    )

    const held2 = resident.hook('PreToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'toolu_res_2',
      tool_input: { command: 'npm publish --tag next' },
    })
    const second = await officeCard()
    const deny = await approvalsCli(['deny', second.approvalId])
    expect(deny.code, deny.stderr).toBe(0)
    const denyOut = (await held2).hookSpecificOutput as {
      permissionDecision: string
      permissionDecisionReason: string
    }
    expect(denyOut.permissionDecision).toBe('deny')
    expect(denyOut.permissionDecisionReason).toContain('the operator refused it')
    await waitFor(() => operator.approvals.get(second.approvalId)?.status === 'cancelled', 5_000, 'closed')
  }, 60_000)

  it('marks a session offline when it ends and reports frames that all match the protocol', async () => {
    const a = mac()
    const end = await commandHook(
      hookScript,
      'SessionEnd',
      { session_id: a.session.sessionId, cwd: a.project, hook_event_name: 'SessionEnd', reason: 'other' },
      hookEnv(a),
    )
    expect(end.code).toBe(0)
    expect(hookOutput(end.stdout)).toEqual({})
    await waitFor(
      () => operator.agent('frontend@mac-a')?.online === false,
      10_000,
      'offline after SessionEnd',
    )
    expect(operator.invalid).toEqual([])
    const audit = await operator.rest('/api/audit?limit=200')
    expect(((await audit.json()) as { chainOk: boolean }).chainOk).toBe(true)
  })
})
