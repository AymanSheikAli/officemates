import { autostartDaemon, isJoined } from '../cli/daemon-control'
import type { LaunchSpec } from '../cli/self'
import { errorMessage } from '../shared/errors'
import type { AgentRegisterParams, AgentRegisterResult, HelloResult } from '../shared/ipc'
import { IpcCallError, IpcClient } from '../shared/ipc-client'
import type { Logger } from '../shared/log'
import { homePaths } from '../shared/paths'
import { VERSION } from '../shared/version'

// The MCP server's link to the local daemon: one long-lived IPC connection that carries the agent
// registration (the daemon marks the agent offline shortly after it closes), re-established with
// backoff when the daemon restarts, plus short-lived connections for calls that wait on colleagues.

export type SessionState = 'starting' | 'ready' | 'not-joined' | 'unavailable' | 'refused' | 'closed'

export interface DaemonSessionOptions {
  home: string
  env: NodeJS.ProcessEnv
  log: Logger
  /** Start the daemon when the socket is not live (default true). */
  autostart?: boolean
  launch?: LaunchSpec
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const AUTOSTART_EVERY_MS = 30_000
const PING_MS = 5_000

export class DaemonSession {
  state: SessionState = 'starting'
  hello: HelloResult | undefined
  registration: AgentRegisterResult | undefined
  lastError: string | undefined
  private ipc: IpcClient | undefined
  private params: AgentRegisterParams | undefined
  /** The id of the last registration, kept while the daemon is away. */
  private lastAgentId: string | undefined
  private readonly waiters = new Set<() => void>()
  private lastAutostart = 0
  private attempt = 0
  private wake: (() => void) | undefined
  /** Called when the daemon knows this session (again), before anybody else can use the connection. */
  onReady: (() => void) | undefined

  constructor(private readonly opts: DaemonSessionOptions) {}

  /** A getter, so TypeScript does not narrow the state across awaits. */
  get closed(): boolean {
    return this.state === 'closed'
  }

  get agentId(): string | undefined {
    return this.registration?.agentId
  }

  /** Begins connecting and registering; resolves after the first attempt (success or not). */
  start(params: AgentRegisterParams): Promise<void> {
    this.params = params
    const first = new Promise<void>((resolve) => {
      void this.run(resolve)
    })
    return first
  }

  /** The session's current id as its hooks report it: /clear and resume change it. */
  noteSession(sessionId: string): void {
    if (this.params) this.params = { ...this.params, sessionId }
  }

  /** Waits until registered, up to timeoutMs. */
  async whenReady(timeoutMs: number): Promise<boolean> {
    if (this.state === 'ready') return true
    if (this.state === 'closed' || timeoutMs <= 0) return false
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(done)
        resolve(this.state === 'ready')
      }
      const timer = setTimeout(done, timeoutMs)
      this.waiters.add(done)
      this.wake?.()
    })
  }

  /** Retry the connection now instead of waiting out the backoff. */
  poke(): void {
    if (this.state !== 'ready' && this.state !== 'closed') this.wake?.()
  }

  /** A call on the registration connection. Throws IpcCallError('unavailable') when not connected. */
  async call<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    const ipc = this.ipc
    if (!ipc || ipc.isClosed) throw new IpcCallError('unavailable', this.unavailableReason())
    return ipc.call<T>(method, params, timeoutMs)
  }

  /**
   * A call that the daemon answers at once if it is well. When it does not, it hangs: the connection is given up,
   * so that every later call fails right away until the daemon answers again. Closing it also tells the daemon
   * that nobody reads the answer any more.
   */
  async callQuick<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    const ipc = this.ipc
    try {
      return await this.call<T>(method, params, timeoutMs)
    } catch (e) {
      if (e instanceof IpcCallError && e.code === 'timeout') {
        this.opts.log.warn('the daemon does not answer; going on without it', { method })
        ipc?.close()
      }
      throw e
    }
  }

  /** Whether the daemon answers. */
  async ping(): Promise<boolean> {
    try {
      await this.callQuick('hello', { client: 'mcp', version: VERSION }, PING_MS)
      return true
    } catch {
      return false
    }
  }

  /**
   * A call on its own connection, for long waits: closing that connection is the only way to tell the
   * daemon a waiting call was abandoned (the client cancelled or timed out), so nothing is consumed
   * on behalf of a caller that is gone.
   */
  async callDedicated<T>(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw new IpcCallError('cancelled', 'cancelled')
    const ipc = await IpcClient.connect(homePaths(this.opts.home).socket, 1500)
    const onAbort = () => ipc.close()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await ipc.call('hello', { client: 'mcp', version: VERSION }, 1500)
      return await ipc.call<T>(method, params, timeoutMs)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      ipc.close()
    }
  }

  /** Text shown to the model when the daemon cannot serve a call. */
  unavailableReason(): string {
    switch (this.state) {
      case 'not-joined':
        return 'This computer has not joined an office yet. Your user can run `officemates` to open one here, or `officemates join <address> <code>` to join one.'
      case 'refused':
        return `The Officemates daemon declined to register this session: ${this.lastError ?? 'no reason given'}.`
      case 'closed':
        return 'This Officemates session is shutting down.'
      default:
        return `The local Officemates daemon is not reachable${this.lastError ? ` (${this.lastError})` : ''}. Your user can run \`officemates doctor\` to check it.`
    }
  }

  async close(): Promise<void> {
    if (this.state === 'closed') return
    const ipc = this.ipc
    const agentId = this.registration?.agentId
    this.state = 'closed'
    this.wake?.()
    for (const w of [...this.waiters]) w()
    if (ipc && !ipc.isClosed && agentId) {
      try {
        await ipc.call('agent.unregister', { agentId }, 500)
      } catch {}
    }
    ipc?.close()
    this.ipc = undefined
  }

  private setState(state: SessionState, error?: string): void {
    if (this.state === 'closed') return
    this.state = state
    if (error !== undefined) this.lastError = error
    if (state === 'ready') {
      this.lastError = undefined
      this.onReady?.()
    }
    for (const w of [...this.waiters]) w()
  }

  private async run(firstAttemptDone: () => void): Promise<void> {
    let reported = false
    const report = () => {
      if (!reported) {
        reported = true
        firstAttemptDone()
      }
    }
    while (!this.closed) {
      const ok = await this.connectOnce()
      report()
      if (this.closed) break
      if (ok) {
        this.attempt = 0
        // Wait until the connection drops, then reconnect right away (the daemon restarted).
        await new Promise<void>((resolve) => {
          this.wake = resolve
          this.ipc?.onClose(resolve)
        })
        this.wake = undefined
        if (this.closed) break
        this.registration = undefined
        this.setState('unavailable', 'daemon connection closed')
        continue
      }
      this.attempt++
      const delay = Math.min(15_000, 500 * 2 ** Math.min(this.attempt, 5))
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay)
        this.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.wake = undefined
    }
    report()
  }

  private async connectOnce(): Promise<boolean> {
    const { home, log } = this.opts
    if (!isJoined(home)) {
      this.setState('not-joined', 'not joined')
      return false
    }
    let ipc: IpcClient | undefined
    try {
      ipc = await this.connect()
      if (!ipc) return false
      const params = this.params
      if (!params) throw new Error('no registration parameters')
      const registration = await ipc.call<AgentRegisterResult>(
        'agent.register',
        this.lastAgentId && !params.agentId ? { ...params, previousAgentId: this.lastAgentId } : params,
        10_000,
      )
      if (this.state === 'closed') {
        ipc.close()
        return false
      }
      this.ipc = ipc
      this.registration = registration
      this.lastAgentId = registration.agentId
      log.info('registered', { agentId: registration.agentId, handle: registration.handle })
      this.setState('ready')
      return true
    } catch (e) {
      ipc?.close()
      const message = errorMessage(e)
      const refused = e instanceof IpcCallError && !['unavailable', 'timeout'].includes(e.code)
      this.setState(refused ? 'refused' : 'unavailable', message)
      log.warn('daemon registration failed', { error: message })
      return false
    }
  }

  private async connect(): Promise<IpcClient | undefined> {
    const { home, env, log } = this.opts
    const socket = homePaths(home).socket
    let hangs = false
    const tryConnect = async (): Promise<IpcClient | undefined> => {
      const ipc = await IpcClient.connect(socket, 1500).catch(() => undefined)
      if (!ipc) return undefined
      try {
        this.hello = await ipc.call<HelloResult>('hello', { client: 'mcp', version: VERSION }, 3000)
        return ipc
      } catch (e) {
        hangs = e instanceof IpcCallError && e.code === 'timeout'
        ipc.close()
        return undefined
      }
    }
    const direct = await tryConnect()
    if (direct) return direct
    if (hangs) {
      // It holds the socket, so a second one could not start.
      this.setState('unavailable', 'the daemon does not answer')
      return undefined
    }
    if (this.opts.autostart === false || Date.now() - this.lastAutostart < AUTOSTART_EVERY_MS) {
      this.setState('unavailable', 'daemon not running')
      return undefined
    }
    this.lastAutostart = Date.now()
    log.info('starting the daemon')
    const hello = await autostartDaemon(home, {
      env,
      ...(this.opts.launch ? { launch: this.opts.launch } : {}),
    })
    if (!hello) {
      this.setState('unavailable', 'the daemon could not be started (see ~/.officemates/logs/daemon.out)')
      return undefined
    }
    for (let i = 0; i < 5; i++) {
      const ipc = await tryConnect()
      if (ipc) return ipc
      await sleep(200)
    }
    this.setState('unavailable', 'daemon not reachable after start')
    return undefined
  }
}
