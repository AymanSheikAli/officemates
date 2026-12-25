import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import WebSocket from 'ws'
import {
  type AgentInfo,
  type Approval,
  type ArtifactMeta,
  type HubToUiFrame,
  HubToUiFrameSchema,
  type Meeting,
  NO_PAGE_KEY,
  PAGE_KEY_HEADER,
  UI_PROTOCOL,
  type UiMessage,
  type UiToHubFrame,
} from '../../src/shared/protocol'

// Real-process helpers: everything runs from a freshly bundled CLI (node <dist>/cli.mjs ...), the way a
// user installs it. Nothing here imports the hub, daemon or MCP server code in-process.

export const ROOT = resolve(__dirname, '../..')
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Bundles cli.mjs + hook.mjs (no web UI) with the real build script. */
export function buildBundle(out: string): { cli: string; hook: string } {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/build.mjs'), '--out', out, '--no-web'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (r.status !== 0) throw new Error(`build failed (${r.status}): ${r.stderr}\n${r.stdout}`)
  return { cli: join(out, 'cli.mjs'), hook: join(out, 'hook.mjs') }
}

/**
 * Environment for every child: nothing from the agent session the tests may run in, and HOME pointed at
 * a scratch directory so no code path can touch the real ~/.claude or ~/.officemates.
 */
export function childEnv(
  fakeHome: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(CLAUDE|OFFICEMATES_|AI_AGENT|CURSOR_|CODEX_|ANTHROPIC_)/.test(k) || k === 'CLAUDECODE') continue
    env[k] = v
  }
  env.HOME = fakeHome
  env.NO_COLOR = '1'
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

export interface Run {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs a process to completion, feeding `input` on stdin. */
export function run(
  command: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; timeoutMs?: number },
): Promise<Run> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd ?? ROOT, env: opts.env, stdio: 'pipe' })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString()
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString()
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${args.join(' ')} timed out\nstdout: ${stdout}\nstderr: ${stderr}`))
    }, opts.timeoutMs ?? 30_000)
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr })
    })
    child.stdin.end(opts.input ?? '')
  })
}

/** A process that keeps running (hub, idle listener): its output so far and its exit. */
export class Proc {
  stdout = ''
  stderr = ''
  readonly exited: Promise<number | null>

  constructor(readonly child: ChildProcess) {
    child.stdout?.on('data', (c: Buffer) => {
      this.stdout += c.toString()
    })
    child.stderr?.on('data', (c: Buffer) => {
      this.stderr += c.toString()
    })
    this.exited = new Promise((r) => child.once('exit', (code) => r(code)))
  }

  async waitOutput(pattern: RegExp, timeoutMs: number, what: string): Promise<RegExpExecArray> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const m = pattern.exec(this.stdout)
      if (m) return m
      if (this.child.exitCode !== null)
        throw new Error(`${what}: process exited\n${this.stdout}\n${this.stderr}`)
      if (Date.now() > deadline) throw new Error(`${what}: timed out\n${this.stdout}\n${this.stderr}`)
      await sleep(25)
    }
  }

  /** SIGTERM, then SIGKILL if it is still around after `graceMs`. */
  async stop(graceMs = 5_000): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.child.kill('SIGTERM')
    const timer = setTimeout(() => this.child.kill('SIGKILL'), graceMs)
    await this.exited
    clearTimeout(timer)
  }
}

export function startProc(
  command: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string; input?: string },
): Proc {
  const child = spawn(command, args, { cwd: opts.cwd ?? ROOT, env: opts.env, stdio: 'pipe' })
  if (opts.input !== undefined) child.stdin?.end(opts.input)
  return new Proc(child)
}

export async function waitFor<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v !== undefined && v !== false) return v
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

// ---------- an agent session: `officemates mcp` driven like Claude Code drives it ----------

export interface ToolText {
  text: string
  isError: boolean
}

export class AgentSession {
  private constructor(
    readonly client: Client,
    readonly sessionId: string,
    readonly cwd: string,
  ) {}

  static async start(opts: {
    cli: string
    env: NodeJS.ProcessEnv
    cwd: string
    sessionId: string
  }): Promise<AgentSession> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [opts.cli, 'mcp'],
      cwd: opts.cwd,
      stderr: 'pipe',
      env: { ...opts.env, CLAUDE_CODE_SESSION_ID: opts.sessionId, CLAUDE_PROJECT_DIR: opts.cwd } as Record<
        string,
        string
      >,
    })
    const client = new Client({ name: 'claude-code', version: '2.1.316' })
    await client.connect(transport)
    return new AgentSession(client, opts.sessionId, opts.cwd)
  }

  /**
   * A model call of one of our tools. Like Claude Code, the PreToolUse hook runs first: the daemon hands
   * colleague text only to calls whose hook it saw.
   */
  async tool(name: string, args: Record<string, unknown> = {}): Promise<ToolText> {
    if (name !== '_hook') {
      await this.hook('PreToolUse', {
        tool_name: `mcp__officemates__${name}`,
        tool_use_id: `toolu_${Math.random().toString(36).slice(2)}`,
        tool_input: args,
      })
    }
    return this.rawTool(name, args)
  }

  private async rawTool(name: string, args: Record<string, unknown>): Promise<ToolText> {
    const r = (await this.client.callTool({ name, arguments: args })) as {
      content?: { text?: string }[]
      isError?: boolean
    }
    return { text: (r.content ?? []).map((c) => c.text ?? '').join(''), isError: r.isError === true }
  }

  /**
   * An mcp_tool hook exactly as Claude Code sends it: the configured `input` with every `${field}`
   * substituted (missing fields become "", objects become JSON text), and no `_meta`.
   */
  async hook(event: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const input: Record<string, string> = {
      hook_event_name: event,
      session_id: this.sessionId,
      prompt_id: '',
      cwd: this.cwd,
      permission_mode: 'default',
      agent_id: '',
      agent_type: '',
    }
    for (const [k, v] of Object.entries(fields)) input[k] = typeof v === 'string' ? v : JSON.stringify(v)
    const r = await this.rawTool('_hook', input)
    if (r.isError) throw new Error(`_hook ${event} failed: ${r.text}`)
    return JSON.parse(r.text) as Record<string, unknown>
  }

  close(): Promise<void> {
    return this.client.close().catch(() => {})
  }
}

/** Runs `node hook.mjs <event>` with a command-hook payload on stdin. */
export function commandHook(
  hookScript: string,
  event: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Run> {
  return run(process.execPath, [hookScript, event], {
    env,
    input: JSON.stringify(payload),
    timeoutMs: 15_000,
  })
}

// ---------- the operator: browser login + /ws/ui ----------

export class Operator {
  readonly frames: HubToUiFrame[] = []
  readonly invalid: string[] = []
  agents = new Map<string, AgentInfo>()
  approvals = new Map<string, Approval>()
  meetings = new Map<string, Meeting>()
  messages: UiMessage[] = []
  artifacts: ArtifactMeta[] = []

  private constructor(
    readonly url: string,
    /** The headers a signed-in browser sends. */
    private readonly session: Record<string, string>,
    private readonly ws: WebSocket,
  ) {
    ws.on('message', (data) => {
      const parsed = HubToUiFrameSchema.safeParse(JSON.parse(data.toString()))
      if (!parsed.success) {
        this.invalid.push(JSON.stringify(parsed.error.issues.slice(0, 3)))
        return
      }
      this.apply(parsed.data)
      this.frames.push(parsed.data)
    })
    ws.on('error', () => {})
  }

  static async login(url: string, token: string): Promise<Operator> {
    const res = await fetch(new URL('/api/login', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url, [PAGE_KEY_HEADER]: NO_PAGE_KEY },
      body: JSON.stringify({ token }),
    })
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`)
    const cookie = (res.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
    const { pageKey } = (await res.json()) as { pageKey: string }
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws/ui`, [UI_PROTOCOL, pageKey], {
      headers: { cookie },
      origin: url,
    })
    // Listens from the start: the snapshot can come together with the answer to the upgrade.
    const op = new Operator(url, { cookie, [PAGE_KEY_HEADER]: pageKey }, ws)
    await new Promise<void>((resolveOpen, reject) => {
      ws.once('open', () => resolveOpen())
      ws.once('unexpected-response', (_req, r) => reject(new Error(`ui upgrade refused: ${r.statusCode}`)))
      ws.once('error', reject)
    })
    await waitFor(() => op.frames.some((f) => f.t === 'snapshot'), 5_000, 'ui snapshot')
    return op
  }

  private apply(f: HubToUiFrame): void {
    switch (f.t) {
      case 'snapshot':
        this.agents = new Map(f.agents.map((a) => [a.agentId, a]))
        this.approvals = new Map(f.approvals.map((a) => [a.approvalId, a]))
        this.meetings = new Map(f.meetings.map((m) => [m.meetingId, m]))
        this.messages = [...f.messages]
        this.artifacts = [...f.artifacts]
        return
      case 'agent.update':
        this.agents.set(f.agent.agentId, f.agent)
        return
      case 'agent.status': {
        const a = this.agents.get(f.agentId)
        if (a) this.agents.set(f.agentId, { ...a, status: f.status })
        return
      }
      case 'approval.update':
        this.approvals.set(f.approval.approvalId, f.approval)
        return
      case 'meeting.update':
        this.meetings.set(f.meeting.meetingId, f.meeting)
        return
      case 'message':
        if (!this.messages.some((m) => m.id === f.message.id)) this.messages.push(f.message)
        return
      case 'artifact.update':
        this.artifacts.push(f.artifact)
        return
      default:
        return
    }
  }

  agent(handle: string): AgentInfo | undefined {
    return [...this.agents.values()].find((a) => a.handle === handle)
  }

  send(frame: UiToHubFrame): void {
    this.ws.send(JSON.stringify(frame))
  }

  /** A REST call as the logged-in browser. */
  async rest(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    const headers: Record<string, string> = { ...this.session }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    if ((init.method ?? 'GET') !== 'GET') headers.origin = this.url
    return fetch(new URL(path, this.url), {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
  }

  close(): void {
    this.ws.close()
  }
}
