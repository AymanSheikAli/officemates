import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DaemonHandle, type DaemonTunables, startDaemon } from '../../src/daemon'
import type { DaemonCore, DaemonDeps } from '../../src/daemon/core'
import { type HubHandle, startHub } from '../../src/hub'
import { saveMachineConfig } from '../../src/shared/config'
import { generateKeyPair } from '../../src/shared/crypto'
import type { AgentRegisterResult, HookResult, ToolResult } from '../../src/shared/ipc'
import { IpcClient } from '../../src/shared/ipc-client'
import { type Logger, silentLogger } from '../../src/shared/log'
import { pairDevice } from '../../src/shared/pair-client'
import { homePaths } from '../../src/shared/paths'

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function waitFor<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 4000,
  what = 'condition',
): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (v !== undefined && v !== false) return v
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(15)
  }
}

export function tempDir(prefix: string): string {
  // Short paths: Unix socket paths are limited to ~104 bytes on macOS.
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/** Logger that keeps lines in memory (tests assert on security logs; bodies must never appear). */
export class MemoryLogger implements Logger {
  readonly lines: { level: string; msg: string; data?: Record<string, unknown> }[] = []
  debug = (msg: string, data?: Record<string, unknown>) => this.push('debug', msg, data)
  info = (msg: string, data?: Record<string, unknown>) => this.push('info', msg, data)
  warn = (msg: string, data?: Record<string, unknown>) => this.push('warn', msg, data)
  error = (msg: string, data?: Record<string, unknown>) => this.push('error', msg, data)
  child = (_name: string): Logger => this
  private push(level: string, msg: string, data?: Record<string, unknown>) {
    this.lines.push(data ? { level, msg, data } : { level, msg })
  }
  text(): string {
    return this.lines.map((l) => `${l.level} ${l.msg} ${JSON.stringify(l.data ?? {})}`).join('\n')
  }
}

export interface TestHub {
  handle: HubHandle
  dir: string
  stop(): Promise<void>
}

export async function startTestHub(): Promise<TestHub> {
  const dir = tempDir('omh-')
  const handle = await startHub({
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    logger: silentLogger,
    webDir: join(dir, 'no-web'),
  })
  return {
    handle,
    dir,
    async stop() {
      await handle.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** What `officemates join` does: a device key, pairing with an invite, config.json. */
export async function joinHome(
  hub: HubHandle,
  machine: string,
  opts: {
    maxLevel?: 'observe' | 'collaborate' | 'trusted'
    shareActivity?: 'full' | 'kind-only' | 'off'
    /** Machine-local settings; default to what a new machine gets (peer, off). */
    operatorTrust?: 'user' | 'peer'
    remoteApprovals?: 'on' | 'off'
  } = {},
): Promise<string> {
  const home = tempDir('omd-')
  const paths = homePaths(home)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const kp = generateKeyPair()
  writeFileSync(paths.key, kp.privateKeyPem, { mode: 0o600 })
  const invite = hub.createInvite({ autoApprove: true })
  const res = await pairDevice({
    hubUrl: hub.url,
    code: invite.display,
    publicKey: kp.publicKey,
    name: machine,
    hostname: `${machine}.local`,
    platform: 'darwin',
    version: '0.0.0-test',
  })
  saveMachineConfig(paths.config, {
    version: 1,
    hubUrl: hub.url,
    hubId: res.hub.id,
    hubName: res.hub.name,
    hubPublicKey: res.hub.publicKey,
    deviceId: res.deviceId,
    name: machine,
    pairedAt: Date.now(),
    policy: {
      maxLevel: opts.maxLevel ?? 'collaborate',
      operatorTrust: opts.operatorTrust ?? 'peer',
      remoteApprovals: opts.remoteApprovals ?? 'off',
    },
    shareActivity: opts.shareActivity ?? 'full',
    autoJoin: 'all',
    insecure: false,
  })
  return home
}

export const FAST_TUNABLES: Partial<DaemonTunables> = {
  graceMs: 300,
  livenessMs: 400,
  statusThrottleMs: 20,
  hubRequestTimeoutMs: 4000,
  orphanListenerMs: 600,
}

export interface TestDaemon {
  home: string
  handle: DaemonHandle
  core: DaemonCore
  log: MemoryLogger
  stop(): Promise<void>
}

export async function startTestDaemon(
  home: string,
  extra: { deps?: Partial<DaemonDeps>; tunables?: Partial<DaemonTunables> } = {},
): Promise<TestDaemon> {
  const log = new MemoryLogger()
  const handle = await startDaemon({
    home,
    logger: log,
    tunables: { ...FAST_TUNABLES, ...extra.tunables },
    ...(extra.deps ? { deps: extra.deps } : {}),
  })
  const core = handle.core as DaemonCore
  return {
    home,
    handle,
    core,
    log,
    async stop() {
      await handle.close()
    },
  }
}

export async function waitConnected(d: TestDaemon): Promise<void> {
  await waitFor(() => d.core.link.connected, 5000, 'daemon connected to the hub')
}

const liveRuntimes = new Set<ChildProcess>()
// Safety net: no fake runtime outlives the test worker, even if a test forgets to stop it.
process.on('exit', () => {
  for (const c of liveRuntimes) if (c.exitCode === null) c.kill('SIGKILL')
})

/** A stand-in agent runtime (the `claude` process): a sleeping child whose pid the session is keyed on. */
export class FakeRuntime {
  readonly child: ChildProcess
  /** argv0 'claude' makes it look like a real Claude Code process to the ancestry walk. */
  constructor(opts: { argv0?: string } = {}) {
    this.child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], {
      stdio: 'ignore',
      ...(opts.argv0 ? { argv0: opts.argv0 } : {}),
    })
    liveRuntimes.add(this.child)
    this.child.once('exit', () => liveRuntimes.delete(this.child))
  }
  get pid(): number {
    return this.child.pid ?? -1
  }
  kill(): void {
    if (this.child.exitCode === null) this.child.kill('SIGKILL')
  }
}

/** Talks to a daemon exactly like the MCP server does (hello, agent.register, tool, mcp_tool hooks). */
export class FakeMcp {
  agentId = ''
  handle = ''
  name = ''
  private constructor(
    readonly client: IpcClient,
    readonly runtime: FakeRuntime,
    readonly sessionId: string,
  ) {}

  static async connect(
    d: TestDaemon,
    o: {
      cwd: string
      sessionId?: string
      nameHint?: string
      runtime?: FakeRuntime
      client?: 'mcp' | 'resident'
      /** Bind to an existing agent (OFFICEMATES_AGENT_ID), as a resident's MCP server does. */
      agentId?: string
    },
  ): Promise<FakeMcp> {
    const client = await IpcClient.connect(d.handle.socketPath)
    const runtime = o.runtime ?? new FakeRuntime()
    const mcp = new FakeMcp(client, runtime, o.sessionId ?? `s-${Math.random().toString(36).slice(2)}`)
    await client.call('hello', { client: o.client ?? 'mcp', version: 'test' })
    const reg = await client.call<AgentRegisterResult>('agent.register', {
      vendor: 'claude-code',
      cwd: o.cwd,
      pid: process.pid,
      ppid: runtime.pid,
      runtimePid: runtime.pid,
      sessionId: mcp.sessionId,
      projectDir: o.cwd,
      ...(o.nameHint ? { nameHint: o.nameHint } : {}),
      ...(o.agentId ? { agentId: o.agentId } : {}),
    })
    mcp.agentId = reg.agentId
    mcp.handle = reg.handle
    mcp.name = reg.name
    return mcp
  }

  /**
   * A model's call of one of our tools. Like Claude Code, the PreToolUse hook runs first: the daemon hands
   * colleague text only to calls whose hook it saw (`hooks: false` leaves it out, as a session whose hooks
   * do not run would).
   */
  async tool(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 60_000,
    opts: { hooks?: boolean } = {},
  ): Promise<ToolResult> {
    if (opts.hooks !== false && name !== '_cancel') {
      await this.hook('PreToolUse', {
        tool_name: `mcp__officemates__${name}`,
        tool_use_id: `toolu_${Math.random().toString(36).slice(2)}`,
        tool_input: JSON.stringify(args),
      })
    }
    return this.client.call<ToolResult>('tool', { agentId: this.agentId, name, args }, timeoutMs)
  }

  /** An mcp_tool hook: the substituted input object, strings everywhere (as Claude Code sends it). */
  hook(event: string, input: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<HookResult> {
    const payload: Record<string, unknown> = {
      hook_event_name: event,
      session_id: this.sessionId,
      permission_mode: 'default',
      ...input,
    }
    return this.client.call<HookResult>(
      'hook',
      {
        vendor: 'claude-code',
        event,
        payload,
        via: 'mcp_tool',
        agentId: this.agentId,
        pid: process.pid,
        ppid: this.runtime.pid,
        env: {},
      },
      timeoutMs,
    )
  }

  close(): void {
    this.client.close()
  }

  stop(): void {
    this.client.close()
    this.runtime.kill()
  }
}

/** The command-hook client (dist/hook.mjs) as it calls the daemon. */
export async function commandHook(
  d: TestDaemon,
  rt: FakeRuntime,
  event: string,
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<HookResult> {
  const client = await IpcClient.connect(d.handle.socketPath)
  try {
    return await client.call<HookResult>(
      'hook',
      {
        vendor: 'claude-code',
        event,
        payload: { hook_event_name: event, ...payload },
        via: 'command',
        pid: process.pid,
        ppid: rt.pid,
        env: { CLAUDE_PID: String(rt.pid), ...env },
      },
      5000,
    )
  } finally {
    client.close()
  }
}

/** The asyncRewake listener (hook.mjs listen): a long call that resolves with exit 2 + stderr to wake. */
export async function startListener(
  d: TestDaemon,
  rt: FakeRuntime,
  sessionId: string,
  timeoutMs = 60_000,
): Promise<{ result: Promise<HookResult>; client: IpcClient }> {
  const client = await IpcClient.connect(d.handle.socketPath)
  const result = client.call<HookResult>(
    'listen',
    {
      pid: process.pid,
      ppid: rt.pid,
      env: { CLAUDE_PID: String(rt.pid), CLAUDE_CODE_SESSION_ID: sessionId },
      sessionId,
      timeoutMs,
    },
    0,
  )
  return { result, client }
}

export function projectDir(root: string, name: string, file?: Record<string, unknown>): string {
  const dir = join(root, name)
  mkdirSync(join(dir, '.git'), { recursive: true })
  if (file) writeFileSync(join(dir, '.officemates.json'), JSON.stringify(file))
  return dir
}

export function parseOut(r: HookResult): Record<string, unknown> {
  return r.stdout ? (JSON.parse(r.stdout) as Record<string, unknown>) : {}
}

export function contextOf(r: HookResult): string | undefined {
  const o = parseOut(r) as { hookSpecificOutput?: { additionalContext?: string } }
  return o.hookSpecificOutput?.additionalContext
}
