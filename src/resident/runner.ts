import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { buildClaudeSettings, buildMcpConfig } from '../cli/claude-config'
import { startDaemonDetached } from '../cli/daemon-control'
import { type InstallPlan, installPlan } from '../cli/self'
import { readStopMarker, STOP_COMMAND } from '../cli/stop-marker'
import { writeJsonAtomic } from '../shared/config'
import { errorMessage } from '../shared/errors'
import type { AgentRegisterParams, AgentRegisterResult } from '../shared/ipc'
import { IpcCallError, IpcClient } from '../shared/ipc-client'
import { type LockHandle, lockOwner, tryAcquireLock } from '../shared/lock'
import type { Logger } from '../shared/log'
import { homePaths } from '../shared/paths'
import { VERSION } from '../shared/version'
import { ClaudeProcess, type ExitInfo, type StreamEvent } from './claude-process'
import { residentEnv } from './env'
import { batchText, ResidentWaitResultSchema, syntheticUserLine } from './format'
import { residentSystemPrompt } from './prompt'
import {
  type ResidentState,
  readResidentState,
  residentDir,
  residentFiles,
  writeResidentState,
} from './state'

// `officemates resident`: keeps one long-lived stream-json claude process per resident agent and feeds
// it colleagues' messages as relayed user lines. One writer per session (a lock file), the session id is
// kept for --resume, and a crashed claude is restarted with backoff (messages it had not finished are
// delivered again).

export interface ResidentOptions {
  home: string
  name: string
  cwd: string
  role?: string
  model?: string
  maxBudgetUsd?: number
  maxTurns?: number
  permissionMode?: string
  /**
   * bypassPermissions turns Claude Code's own checks off, so nothing is left once the Officemates gate stops
   * (its MCP server dies, for example). Refused unless this is set.
   */
  allowBypassPermissions?: boolean
  /** More variables claude may see, by name (`--env`). It gets only what it needs otherwise. */
  passEnv?: string[]
  /** Start a new conversation instead of resuming the saved one. */
  newSession?: boolean
  /** Handle one batch of messages, then exit (tests, cron-style use). */
  once?: boolean
  claudeBin: string
  log: Logger
  env?: NodeJS.ProcessEnv
  plan?: InstallPlan
  /** Long-poll chunk for resident.wait. */
  waitChunkMs?: number
  /** A turn running longer than this is interrupted. */
  turnTimeoutMs?: number
  backoff?: { initialMs: number; maxMs: number }
}

const REDELIVERED = '(Delivered again: the agent restarted before finishing this.)'

/** Claude Code's mode that skips its own permission checks (also what --dangerously-skip-permissions sets). */
export function isBypassMode(mode: string | undefined): boolean {
  return mode !== undefined && mode.trim().toLowerCase() === 'bypasspermissions'
}

export const BYPASS_REFUSED =
  "--permission-mode bypassPermissions turns Claude Code's own permission checks off. If the Officemates gate stops (for example when its MCP server dies), a message from another agent could then run anything on this computer"
/** `once` gives up after this many starts in a row that die within seconds without finishing a turn. */
const MAX_QUICK_FAILURES = 5

class Pulse {
  private waiters: Array<() => void> = []
  notify(): void {
    const w = this.waiters
    this.waiters = []
    for (const f of w) f()
  }
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(0, ms))
      const self = this
      function done() {
        clearTimeout(timer)
        self.waiters = self.waiters.filter((x) => x !== done)
        resolve()
      }
      this.waiters.push(done)
    })
  }
}

interface Inflight {
  text: string
  sentAt: number
}

export class ResidentRunner {
  readonly dir: string
  private readonly files: ReturnType<typeof residentFiles>
  private state!: ResidentState
  private ipc: IpcClient | undefined
  private registration: AgentRegisterResult | undefined
  private proc: ClaudeProcess | undefined
  private readonly inflight = new Map<string, Inflight>()
  private readonly redeliver: string[] = []
  private readonly pulse = new Pulse()
  private stopping = false
  private stopped: Promise<void> | undefined
  private waitAbort: AbortController | undefined
  private lock: LockHandle | undefined
  private restarts = 0
  private quickFailures = 0
  private sawResult = false
  private lastExitNote: string | undefined
  private restartAt = 0
  private lastDaemonStart = 0
  private readonly env: NodeJS.ProcessEnv
  private readonly plan: InstallPlan
  private readonly log: Logger

  constructor(private readonly opts: ResidentOptions) {
    this.dir = residentDir(opts.home, opts.name)
    this.files = residentFiles(this.dir)
    this.env = opts.env ?? process.env
    this.plan = opts.plan ?? installPlan(this.env)
    this.log = opts.log
  }

  get agentId(): string | undefined {
    return this.registration?.agentId
  }

  get claude(): ClaudeProcess | undefined {
    return this.proc
  }

  /** Runs until stop() (or one handled batch with `once`). */
  async run(): Promise<void> {
    const { opts } = this
    if (isBypassMode(opts.permissionMode) && !opts.allowBypassPermissions)
      throw new Error(`${BYPASS_REFUSED}. Pass --allow-bypass-permissions to run it anyway.`)
    if (!existsSync(opts.cwd) || !statSync(opts.cwd).isDirectory())
      throw new Error(`${opts.cwd} is not a directory`)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.lock = tryAcquireLock(this.files.lock)
    if (!this.lock) {
      const owner = lockOwner(this.files.lock)
      throw new Error(`resident '${opts.name}' is already running${owner ? ` (pid ${owner.pid})` : ''}`)
    }
    try {
      const saved = opts.newSession ? undefined : readResidentState(this.dir)
      this.state = {
        version: 1,
        name: opts.name,
        sessionId: saved?.sessionId ?? randomUUID(),
        resumable: saved?.resumable ?? false,
        turns: saved?.turns ?? 0,
        costUsd: saved?.costUsd ?? 0,
        updatedAt: Date.now(),
        cwd: opts.cwd,
        pid: process.pid,
        startedAt: Date.now(),
        ...(saved?.agentId ? { agentId: saved.agentId } : {}),
        ...(opts.role ? { role: opts.role } : {}),
      }
      await this.ensureRegistered()
      this.writeConfigs()
      this.saveState()
      await this.loop()
    } finally {
      await this.stop('run finished')
    }
  }

  stop(reason: string): Promise<void> {
    this.stopped ??= this.shutdown(reason)
    return this.stopped
  }

  // ---------- daemon ----------

  private async connect(): Promise<IpcClient> {
    const ipc = await IpcClient.connect(homePaths(this.opts.home).socket, 1500)
    try {
      await ipc.call('hello', { client: 'resident', version: VERSION }, 3_000)
      return ipc
    } catch (e) {
      ipc.close()
      throw e
    }
  }

  private registerParams(agentId?: string): AgentRegisterParams {
    return {
      vendor: 'claude-code',
      cwd: this.opts.cwd,
      pid: process.pid,
      ppid: process.ppid,
      nameHint: this.opts.name,
      ...(this.opts.role ? { roleHint: this.opts.role.slice(0, 200) } : {}),
      clientName: 'officemates-resident',
      clientVersion: VERSION,
      ...(agentId ? { agentId } : {}),
    }
  }

  private async ensureRegistered(): Promise<void> {
    // `officemates daemon stop` is the owner's brake: a resident waits for `daemon start` instead.
    const stopped = readStopMarker(this.opts.home)
    if (!stopped && Date.now() - this.lastDaemonStart > 30_000) {
      this.lastDaemonStart = Date.now()
      await startDaemonDetached(this.opts.home, { env: this.env })
    }
    let ipc: IpcClient
    try {
      ipc = await this.connect()
    } catch (e) {
      if (!stopped) throw e
      throw new Error(
        `the daemon was stopped with \`officemates daemon stop\`, and residents do not start it again. Start it with: ${STOP_COMMAND}`,
      )
    }
    let reg: AgentRegisterResult
    try {
      reg = await ipc.call<AgentRegisterResult>(
        'agent.register',
        this.registerParams(this.state.agentId),
        10_000,
      )
    } catch (e) {
      // The daemon forgot the saved id (agents.json removed): register afresh under the same name.
      if (!(e instanceof IpcCallError && e.code === 'not_found' && this.state.agentId)) {
        ipc.close()
        throw e
      }
      reg = await ipc.call<AgentRegisterResult>('agent.register', this.registerParams(), 10_000)
    }
    this.ipc = ipc
    this.registration = reg
    this.state.agentId = reg.agentId
    this.state.handle = reg.handle
    this.log.info('registered', { agentId: reg.agentId, handle: reg.handle })
    ipc.onClose(() => {
      if (this.ipc === ipc) this.ipc = undefined
      if (!this.stopping) void this.reregister()
    })
  }

  private async reregister(): Promise<void> {
    let delay = 500
    while (!this.stopping && !this.ipc) {
      try {
        await this.ensureRegistered()
        this.saveState()
        return
      } catch (e) {
        this.log.warn('waiting for the daemon', { error: errorMessage(e) })
        await this.pulse.wait(delay)
        delay = Math.min(delay * 2, 10_000)
      }
    }
  }

  private async waitForMessages(): Promise<string | undefined> {
    const agentId = this.agentId
    if (!agentId) {
      await this.pulse.wait(1_000)
      return undefined
    }
    const abort = new AbortController()
    this.waitAbort = abort
    const chunk = this.opts.waitChunkMs ?? 30_000
    let ipc: IpcClient | undefined
    try {
      ipc = await this.connect()
      const conn = ipc
      abort.signal.addEventListener('abort', () => conn.close(), { once: true })
      const raw = await conn.call('resident.wait', { agentId, timeoutMs: chunk }, chunk + 15_000)
      const parsed = ResidentWaitResultSchema.safeParse(raw)
      if (!parsed.success) {
        this.log.warn('unexpected resident.wait answer')
        return undefined
      }
      return batchText(parsed.data)
    } catch (e) {
      if (!abort.signal.aborted) {
        this.log.debug('resident.wait failed', { error: errorMessage(e) })
        await this.pulse.wait(2_000)
      }
      return undefined
    } finally {
      ipc?.close()
      if (this.waitAbort === abort) this.waitAbort = undefined
    }
  }

  // ---------- claude ----------

  private writeConfigs(): void {
    const settings = buildClaudeSettings(this.plan, {
      listener: false,
      allowTools: true,
      refuseNativeInbound: true,
      deny: ['SendMessage', 'ListAgents'],
    })
    const mcpEnv: Record<string, string> = { OFFICEMATES_HOME: this.opts.home }
    if (this.state.agentId) mcpEnv.OFFICEMATES_AGENT_ID = this.state.agentId
    writeJsonAtomic(this.files.settings, settings)
    writeJsonAtomic(this.files.mcp, buildMcpConfig(this.plan, mcpEnv))
  }

  claudeArgs(): string[] {
    const { opts } = this
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-hook-events',
      '--replay-user-messages',
      ...(this.state.resumable ? ['--resume', this.state.sessionId] : ['--session-id', this.state.sessionId]),
      // `=` keeps Claude Code's variadic options from swallowing the following arguments.
      `--mcp-config=${this.files.mcp}`,
      `--settings=${this.files.settings}`,
      '--disallowedTools=SendMessage,ListAgents',
      '--append-system-prompt',
      residentSystemPrompt({
        handle: this.registration?.handle ?? opts.name,
        machine: this.registration?.machine ?? 'this machine',
        cwd: opts.cwd,
        ...(opts.role ? { role: opts.role } : {}),
      }),
    ]
    if (opts.model) args.push(`--model=${opts.model}`)
    if (opts.maxBudgetUsd !== undefined) args.push(`--max-budget-usd=${opts.maxBudgetUsd}`)
    if (opts.maxTurns !== undefined) args.push(`--max-turns=${opts.maxTurns}`)
    // Always given: a default mode in the user's settings, even bypassPermissions, is not meant for an agent
    // that acts on messages from others.
    args.push(`--permission-mode=${opts.permissionMode ?? 'default'}`)
    return args
  }

  childEnv(): NodeJS.ProcessEnv {
    // What Claude Code needs and nothing else; nothing of a session that launched the runner leaks in.
    const { env } = residentEnv(this.env, this.opts.passEnv)
    env.OFFICEMATES_HOME = this.opts.home
    if (this.state.agentId) env.OFFICEMATES_AGENT_ID = this.state.agentId
    else delete env.OFFICEMATES_AGENT_ID
    return env
  }

  /** Names of the variables claude does not get (for the start-up note; never values). */
  droppedEnv(): string[] {
    return residentEnv(this.env, this.opts.passEnv).dropped
  }

  private spawnClaude(): void {
    this.writeConfigs()
    const proc = new ClaudeProcess({
      bin: this.opts.claudeBin,
      args: this.claudeArgs(),
      cwd: this.opts.cwd,
      env: this.childEnv(),
      log: this.log,
    })
    this.proc = proc
    this.sawResult = false
    this.state.claudePid = proc.pid
    this.log.info('claude started', {
      pid: proc.pid,
      session: this.state.sessionId,
      resume: this.state.resumable,
    })
    proc.on('init', () => {
      if (proc.apiKeySource) this.state.apiKeySource = proc.apiKeySource
      if (proc.model) this.state.model = proc.model
      this.saveState()
    })
    proc.on('result', (ev) => this.onResult(ev))
    proc.on('lifecycle', (ev) => {
      if (ev.state === 'completed' && typeof ev.command_uuid === 'string') {
        if (this.inflight.delete(ev.command_uuid)) this.pulse.notify()
      }
    })
    proc.on('exit', (info) => this.onExit(proc, info))
    this.saveState()
  }

  private onResult(ev: StreamEvent): void {
    const uuids = new Set<string>()
    if (Array.isArray(ev.user_message_uuids))
      for (const u of ev.user_message_uuids) if (typeof u === 'string') uuids.add(u)
    if (typeof ev.user_message_uuid === 'string') uuids.add(ev.user_message_uuid)
    for (const u of uuids) this.inflight.delete(u)
    this.sawResult = true
    this.state.resumable = true
    this.state.turns++
    this.state.lastResultAt = Date.now()
    if (typeof ev.total_cost_usd === 'number') this.state.costUsd = ev.total_cost_usd
    if (ev.is_error === true)
      this.log.warn('turn ended with an error', { subtype: ev.subtype, reason: ev.terminal_reason })
    this.saveState()
    this.pulse.notify()
  }

  private onExit(proc: ClaudeProcess, info: ExitInfo): void {
    if (this.proc === proc) this.proc = undefined
    this.state.claudePid = undefined
    if (this.stopping) {
      this.pulse.notify()
      return
    }
    this.log.warn('claude exited', { code: info.code, signal: info.signal, stderr: info.stderr.slice(-500) })
    if (/already in use/i.test(info.stderr)) this.state.resumable = true
    if (/no conversation found|not found.*session|session.*not found/i.test(info.stderr)) {
      this.state.sessionId = randomUUID()
      this.state.resumable = false
    }
    // Messages the crashed process had not finished go out again to the restarted one.
    for (const item of this.inflight.values()) this.redeliver.push(item.text)
    this.inflight.clear()
    if (info.uptimeMs > 120_000) this.restarts = 0
    this.lastExitNote = info.stderr.split('\n').filter(Boolean).at(-1) ?? `exit code ${info.code}`
    this.quickFailures = info.uptimeMs < 10_000 && !this.sawResult ? this.quickFailures + 1 : 0
    const backoff = this.opts.backoff ?? { initialMs: 1_000, maxMs: 60_000 }
    const delay = Math.min(backoff.maxMs, backoff.initialMs * 2 ** Math.min(this.restarts, 10))
    this.restarts++
    this.restartAt = Date.now() + delay
    this.saveState()
    this.waitAbort?.abort()
    this.pulse.notify()
  }

  private send(text: string): void {
    const proc = this.proc
    const line = syntheticUserLine(text)
    if (proc?.write(line)) {
      this.inflight.set(line.uuid, { text, sentAt: Date.now() })
      this.log.info('delivered messages', { uuid: line.uuid, chars: text.length })
    } else {
      this.redeliver.push(text)
    }
  }

  private async loop(): Promise<void> {
    const turnTimeout = this.opts.turnTimeoutMs ?? 60 * 60_000
    let handled = false
    while (!this.stopping) {
      if (!this.proc) {
        if (this.opts.once && this.quickFailures >= MAX_QUICK_FAILURES) {
          throw new Error(`claude keeps exiting right after start: ${this.lastExitNote ?? 'no output'}`)
        }
        const wait = this.restartAt - Date.now()
        if (wait > 0) {
          await this.pulse.wait(wait)
          continue
        }
        this.spawnClaude()
        continue
      }
      if (this.inflight.size > 0) {
        const oldest = Math.min(...[...this.inflight.values()].map((i) => i.sentAt))
        const left = oldest + turnTimeout - Date.now()
        if (left <= 0) {
          this.log.warn('turn timed out; interrupting it')
          const ok = this.proc.supports('interrupt_receipt_v1') && (await this.proc.interrupt())
          if (!ok) this.proc.kill('SIGTERM')
          this.inflight.clear()
          continue
        }
        await this.pulse.wait(Math.min(left, 5_000))
        continue
      }
      const again = this.redeliver.shift()
      if (again !== undefined) {
        this.send(again.startsWith(REDELIVERED) ? again : `${REDELIVERED}\n${again}`)
        handled = true
        continue
      }
      if (this.opts.once && handled) break
      const text = await this.waitForMessages()
      if (this.stopping || text === undefined) continue
      if (!this.proc) {
        this.redeliver.push(text)
        continue
      }
      this.send(text)
      handled = true
    }
  }

  private saveState(): void {
    if (!this.state) return
    try {
      writeResidentState(this.dir, this.state)
    } catch (e) {
      this.log.warn('cannot write resident state', { error: errorMessage(e) })
    }
  }

  private async shutdown(reason: string): Promise<void> {
    this.stopping = true
    this.log.info('stopping', { reason })
    this.waitAbort?.abort()
    this.pulse.notify()
    const proc = this.proc
    if (proc && !proc.exited) {
      if (this.inflight.size > 0 && proc.supports('interrupt_receipt_v1')) await proc.interrupt(3_000)
      proc.closeInput()
      if (!(await proc.waitExit(5_000))) {
        proc.kill('SIGTERM')
        if (!(await proc.waitExit(2_000))) proc.kill('SIGKILL')
      }
    }
    const ipc = this.ipc
    this.ipc = undefined
    if (ipc && this.registration) {
      try {
        await ipc.call('agent.unregister', { agentId: this.registration.agentId }, 1_000)
      } catch {}
    }
    ipc?.close()
    if (this.state) {
      this.state.pid = undefined
      this.state.claudePid = undefined
      this.saveState()
    }
    this.lock?.release()
  }
}
