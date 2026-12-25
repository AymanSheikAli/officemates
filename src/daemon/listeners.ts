import type { HookResult } from '../shared/ipc'
import type { Logger } from '../shared/log'
import type { Handoff } from './ipc-server'
import type { LocalAgent } from './registry'

// Idle listeners: background hooks of Claude Code sessions (asyncRewake) that long-poll the daemon. A session
// that sits at its prompt can be woken in no other way, and Claude Code starts a new listener only at the next
// hook, so one that ends too early leaves the session deaf until its user types something. Therefore a listener
// belongs to the Claude Code process it was started from, for as long as that process lives: /clear and resume
// change the session id, the MCP server may restart, and the daemon may learn about the session after its
// listener. It is matched to whatever agent that process is right now.

export interface Runtime {
  pid: number
  start?: string
}

export interface ListenRequest {
  runtime: Runtime | undefined
  sessionId: string | undefined
  /** Aborts when the listener process is gone. */
  signal: AbortSignal
  timeoutMs: number
}

interface Parked {
  request: ListenRequest
  since: number
  agent?: LocalAgent
  resolve: (r: HookResult | Handoff) => void
  /** Ends a listener that belongs to no agent. */
  orphanTimer?: NodeJS.Timeout
}

export interface ListenerHost {
  log: Logger
  now(): number
  findAgent(request: ListenRequest): LocalAgent | undefined
  isAlive(runtime: Runtime): boolean
  /** The wake for the agent when it is idle and messages wait. */
  wake(agent: LocalAgent): Handoff | undefined
}

const QUIET: HookResult = { exitCode: 0 }

export class IdleListeners {
  private readonly parked = new Set<Parked>()

  constructor(
    private readonly host: ListenerHost,
    /** How long a listener waits for its session to register. The MCP server may retry only every 15 s. */
    private readonly orphanMs: number,
  ) {}

  park(request: ListenRequest, answer: (r: HookResult | Handoff) => void): void {
    const listener: Parked = { request, since: this.host.now(), resolve: () => {} }
    const timer = setTimeout(() => listener.resolve(QUIET), Math.max(0, request.timeoutMs))
    timer.unref()
    listener.resolve = (r) => {
      if (!this.parked.delete(listener)) return
      clearTimeout(timer)
      clearTimeout(listener.orphanTimer)
      answer(r)
    }
    this.parked.add(listener)
    request.signal.addEventListener('abort', () => listener.resolve(QUIET), { once: true })
    if (request.signal.aborted) listener.resolve(QUIET)
    if (!this.parked.has(listener)) return
    this.match(listener)
    if (!listener.agent && this.parked.has(listener)) this.orphan(listener, this.orphanMs)
  }

  /** Agents came, went or changed sessions: every listener finds its agent again. */
  rematch(): void {
    for (const l of [...this.parked]) this.match(l)
  }

  /** Wakes the agent's session if it is idle and something waits for it. */
  check(agent: LocalAgent): void {
    const listener = this.of(agent)
    const wake = listener && this.host.wake(agent)
    if (wake) listener.resolve(wake)
  }

  /** When the agent's listener was parked, or undefined when it has none. */
  since(agent: LocalAgent): number | undefined {
    return this.of(agent)?.since
  }

  /** The session is over. */
  retire(agent: LocalAgent): void {
    this.of(agent)?.resolve(QUIET)
  }

  /**
   * The agent's MCP server is gone, but its Claude Code process may live on and start another one. With
   * `graceMs` the listener ends unless that happens soon: Claude Code closes its MCP servers when it exits, and
   * a session that was only given a stream of prompts would wait for the listener before it does.
   */
  release(agent: LocalAgent, graceMs?: number): void {
    const listener = this.of(agent)
    if (!listener) return
    delete listener.agent
    if (graceMs !== undefined) this.orphan(listener, graceMs)
  }

  /** Ends the listeners whose Claude Code process is gone. */
  sweep(): void {
    for (const l of [...this.parked])
      if (l.request.runtime && !this.host.isAlive(l.request.runtime)) l.resolve(QUIET)
  }

  /** The daemon stops. The listeners get no answer: their connection closes and they come back to the next one. */
  close(): void {
    for (const l of this.parked) clearTimeout(l.orphanTimer)
    this.parked.clear()
  }

  private of(agent: LocalAgent): Parked | undefined {
    for (const l of this.parked) if (l.agent === agent) return l
    return undefined
  }

  private match(listener: Parked): void {
    const agent = this.host.findAgent(listener.request)
    if (!agent || agent === listener.agent) return
    // A newer listener of the same session takes over; the older one is of no use any more.
    const other = this.of(agent)
    if (other && other.since > listener.since) {
      listener.resolve(QUIET)
      return
    }
    listener.agent = agent
    clearTimeout(listener.orphanTimer)
    other?.resolve(QUIET)
    this.check(agent)
  }

  private orphan(listener: Parked, ms: number): void {
    clearTimeout(listener.orphanTimer)
    listener.orphanTimer = setTimeout(() => {
      this.host.log.info('an idle listener ended: its session is not connected to Officemates', {
        sessionId: listener.request.sessionId,
        pid: listener.request.runtime?.pid,
      })
      listener.resolve(QUIET)
    }, ms)
    listener.orphanTimer.unref()
  }
}
