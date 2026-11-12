import { lstatSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { dirname } from 'node:path'

// Deliberately dependency-free: the hook client bundles this file and must start fast.

/**
 * Why a socket path must not be trusted, or undefined when it is fine. The daemon's socket lives in a
 * directory only this user can enter (the /tmp fallback included); a socket somewhere else, a symlink, or
 * one owned by another user could be another local user listening in to answer our hooks.
 */
export function untrustedSocket(socketPath: string): string | undefined {
  if (typeof process.getuid !== 'function') return undefined
  const uid = process.getuid()
  let dir: ReturnType<typeof lstatSync>
  let sock: ReturnType<typeof lstatSync>
  try {
    dir = lstatSync(dirname(socketPath))
    sock = lstatSync(socketPath)
  } catch {
    return undefined // missing: connect() reports it as unavailable
  }
  if (dir.isSymbolicLink() || !dir.isDirectory()) return 'its directory is not a plain directory'
  if (dir.uid !== uid) return 'its directory belongs to another user'
  if ((dir.mode & 0o077) !== 0) return 'its directory is open to other users'
  if (sock.isSymbolicLink() || !sock.isSocket()) return 'it is not a socket'
  if (sock.uid !== uid) return 'it belongs to another user'
  return undefined
}

export class IpcCallError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'IpcCallError'
  }
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout | undefined
}

const MAX_LINE = 4_194_304

export class IpcClient {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private buffer = ''
  private closed = false
  private closeListeners: Array<() => void> = []

  private constructor(private readonly socket: Socket) {
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => this.onData(chunk))
    socket.on('close', () => {
      this.failAll(new IpcCallError('unavailable', 'daemon connection closed'))
      const listeners = this.closeListeners
      this.closeListeners = []
      for (const l of listeners) l()
    })
    socket.on('error', (err) => this.failAll(new IpcCallError('unavailable', err.message)))
  }

  /** True once the connection closed or failed; every later call rejects. */
  get isClosed(): boolean {
    return this.closed
  }

  /** Runs once when the socket closes (daemon exit, restart or close()). */
  onClose(listener: () => void): void {
    if (this.socket.destroyed) listener()
    else this.closeListeners.push(listener)
  }

  static connect(socketPath: string, timeoutMs = 1500): Promise<IpcClient> {
    const bad = untrustedSocket(socketPath)
    if (bad) return Promise.reject(new IpcCallError('unavailable', `refusing the daemon socket: ${bad}`))
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath)
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new IpcCallError('unavailable', 'daemon connect timeout'))
      }, timeoutMs)
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve(new IpcClient(socket))
      })
      socket.once('error', (err) => {
        clearTimeout(timer)
        reject(new IpcCallError('unavailable', err.message))
      })
    })
  }

  /** timeoutMs 0 means wait forever (used for long holds bounded by the daemon). */
  call<T = unknown>(method: string, params: unknown, timeoutMs = 10_000): Promise<T> {
    if (this.closed) return Promise.reject(new IpcCallError('unavailable', 'daemon connection closed'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new IpcCallError('timeout', `daemon call ${method} timed out`))
            }, timeoutMs)
          : undefined
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.socket.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  close(): void {
    this.closed = true
    this.socket.end()
    this.socket.destroy()
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    if (this.buffer.length > MAX_LINE) {
      this.failAll(new IpcCallError('too_large', 'daemon response too large'))
      this.socket.destroy()
      return
    }
    let nl = this.buffer.indexOf('\n')
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      if (line.trim()) this.onLine(line)
      nl = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (typeof msg.id !== 'number') return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (p.timer) clearTimeout(p.timer)
    if (msg.ok === true) p.resolve(msg.result)
    else
      p.reject(
        new IpcCallError(
          typeof msg.error?.code === 'string' ? msg.error.code : 'internal',
          typeof msg.error?.message === 'string' ? msg.error.message : 'daemon error',
        ),
      )
  }

  private failAll(err: Error): void {
    this.closed = true
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(err)
      this.pending.delete(id)
    }
  }
}
