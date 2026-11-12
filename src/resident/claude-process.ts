import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Logger } from '../shared/log'

// One long-lived `claude -p --input-format stream-json --output-format stream-json` process: NDJSON in on
// stdin, NDJSON events out on stdout.

export interface StreamEvent {
  type: string
  subtype?: string
  [key: string]: unknown
}

export interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  /** Last part of stderr, for diagnostics. */
  stderr: string
  /** Milliseconds the process lived. */
  uptimeMs: number
}

interface Events {
  init: [StreamEvent]
  result: [StreamEvent]
  lifecycle: [StreamEvent]
  event: [StreamEvent]
  exit: [ExitInfo]
}

export interface ClaudeProcessOptions {
  bin: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  log: Logger
}

const MAX_LINE = 16 * 1024 * 1024
const STDERR_TAIL = 4000

export class ClaudeProcess extends EventEmitter<Events> {
  readonly child: ChildProcess
  sessionId: string | undefined
  capabilities: string[] = []
  apiKeySource: string | undefined
  model: string | undefined
  exited = false
  private exitInfo: ExitInfo | undefined
  private buffer = ''
  private stderrTail = ''
  private readonly startedAt = Date.now()
  private readonly controls = new Map<string, (ev: StreamEvent) => void>()

  constructor(private readonly opts: ClaudeProcessOptions) {
    super()
    this.child = spawn(opts.bin, opts.args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', (chunk: string) => this.onData(chunk))
    this.child.stderr?.setEncoding('utf8')
    this.child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL)
    })
    // EPIPE when claude exits while we write: the exit handler reports it.
    this.child.stdin?.on('error', () => {})
    this.child.once('error', (e) => {
      this.stderrTail = `${this.stderrTail}\n${e.message}`.slice(-STDERR_TAIL)
      this.finish(null, null)
    })
    this.child.once('exit', (code, signal) => this.finish(code, signal))
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get stderr(): string {
    return this.stderrTail
  }

  supports(capability: string): boolean {
    return this.capabilities.includes(capability)
  }

  /** Writes one NDJSON line to claude's stdin. False when the process is gone. */
  write(obj: unknown): boolean {
    const stdin = this.child.stdin
    if (this.exited || !stdin || stdin.destroyed || !stdin.writable) return false
    stdin.write(`${JSON.stringify(obj)}\n`)
    return true
  }

  /** Ends the current turn but keeps the process (control_request interrupt). */
  async interrupt(timeoutMs = 5_000): Promise<boolean> {
    if (this.exited) return false
    const requestId = `om-int-${randomUUID().slice(0, 8)}`
    const answered = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.controls.delete(requestId)
        resolve(false)
      }, timeoutMs)
      this.controls.set(requestId, (ev) => {
        clearTimeout(timer)
        const response = ev.response as { subtype?: string } | undefined
        resolve(response?.subtype === 'success')
      })
    })
    if (!this.write({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })) {
      this.controls.delete(requestId)
      return false
    }
    return answered
  }

  /** Closing stdin ends the session cleanly (SessionEnd runs). */
  closeInput(): void {
    try {
      this.child.stdin?.end()
    } catch {}
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (!this.exited) this.child.kill(signal)
  }

  waitExit(timeoutMs: number): Promise<ExitInfo | undefined> {
    if (this.exitInfo) return Promise.resolve(this.exitInfo)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs)
      this.once('exit', (info) => {
        clearTimeout(timer)
        resolve(info)
      })
    })
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.exited = true
    this.exitInfo = { code, signal, stderr: this.stderrTail.trim(), uptimeMs: Date.now() - this.startedAt }
    for (const [, cb] of this.controls) cb({ type: 'control_response', response: { subtype: 'error' } })
    this.controls.clear()
    this.emit('exit', this.exitInfo)
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    if (this.buffer.length > MAX_LINE) {
      this.opts.log.warn('claude printed an oversized line; dropping it')
      this.buffer = ''
      return
    }
    let nl = this.buffer.indexOf('\n')
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line) this.onLine(line)
      nl = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let ev: StreamEvent
    try {
      ev = JSON.parse(line) as StreamEvent
    } catch {
      return
    }
    if (typeof ev !== 'object' || ev === null || typeof ev.type !== 'string') return
    if (typeof ev.session_id === 'string') this.sessionId = ev.session_id
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          if (Array.isArray(ev.capabilities))
            this.capabilities = ev.capabilities.filter((c) => typeof c === 'string')
          if (typeof ev.apiKeySource === 'string') this.apiKeySource = ev.apiKeySource
          if (typeof ev.model === 'string') this.model = ev.model
          this.emit('init', ev)
          return
        }
        break
      case 'result':
        this.emit('result', ev)
        return
      case 'command_lifecycle':
        this.emit('lifecycle', ev)
        return
      case 'control_response': {
        const response = ev.response as { request_id?: unknown } | undefined
        const id = typeof response?.request_id === 'string' ? response.request_id : undefined
        const cb = id ? this.controls.get(id) : undefined
        if (id && cb) {
          this.controls.delete(id)
          cb(ev)
        }
        return
      }
    }
    this.emit('event', ev)
  }
}
