import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { ZodError } from 'zod'
import { isOfficematesError, OfficematesError } from '../shared/errors'
import type { HelloParams, IpcResponse } from '../shared/ipc'
import { IpcRequestSchema } from '../shared/ipc'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'
import { pidAlive } from './ancestry'

// NDJSON over a Unix socket: one JSON request per line, answered out of order by id. The socket lives in
// a 0700 directory and is created 0600. One daemon per home: a lock file guards start-up and a live
// socket means another daemon is running; a stale socket (ECONNREFUSED) left by a crash is replaced.

/**
 * A result whose delivery matters (it carries messages for the model). `done(true)` runs once the
 * response was flushed to the client's socket, `done(false)` when the client was already gone.
 */
export class Handoff {
  constructor(
    readonly result: unknown,
    readonly done: (ok: boolean) => void,
  ) {}
}

export type ClientKind = HelloParams['client']

export class IpcConn {
  client: ClientKind | undefined
  private readonly controller = new AbortController()

  constructor(
    readonly id: number,
    readonly socket: Socket,
  ) {}

  get closed(): boolean {
    return this.controller.signal.aborted
  }

  /** Aborts when the client disconnects; long waits listen to it. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  markClosed(): void {
    if (!this.controller.signal.aborted) this.controller.abort()
  }
}

export type IpcDispatch = (method: string, params: unknown, conn: IpcConn) => Promise<unknown>

export interface IpcServerOptions {
  socketPath: string
  lockFile: string
  pidFile: string
  log: Logger
  dispatch: IpcDispatch
  onClose?: (conn: IpcConn) => void
}

/** 'live' when something answers on the socket. */
export function probeSocket(path: string, timeoutMs = 1000): Promise<'live' | 'stale' | 'absent' | 'error'> {
  return new Promise((resolve) => {
    const socket = createConnection(path)
    const timer = setTimeout(() => {
      socket.destroy()
      resolve('error')
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve('live')
    })
    socket.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      if (e.code === 'ECONNREFUSED' || e.code === 'ENOTSOCK') resolve('stale')
      else if (e.code === 'ENOENT') resolve('absent')
      else resolve('error')
    })
  })
}

/** Creates the directory 0700 and refuses one that another user owns or that is a symlink. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new OfficematesError('forbidden', `${dir} is not a plain directory`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && st.uid !== uid) {
    throw new OfficematesError('forbidden', `${dir} belongs to another user`)
  }
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700)
}

function errorBody(e: unknown): { code: string; message: string } {
  if (isOfficematesError(e)) return { code: e.code, message: e.message }
  if (e instanceof ZodError) {
    const issue = e.issues[0]
    const where = issue?.path.length ? `${issue.path.map(String).join('.')}: ` : ''
    return { code: 'bad_request', message: `invalid params: ${where}${issue?.message ?? 'invalid'}` }
  }
  return { code: 'internal', message: 'internal daemon error' }
}

/** Locks held by this process (tests run several daemons in one process, one per home). */
const heldLocks = new Set<string>()

export class IpcServer {
  private server: Server | undefined
  private readonly conns = new Set<IpcConn>()
  private seq = 0
  private lockHeld = false

  constructor(private readonly opts: IpcServerOptions) {}

  get connections(): ReadonlySet<IpcConn> {
    return this.conns
  }

  async listen(): Promise<void> {
    const { socketPath, log } = this.opts
    ensurePrivateDir(dirname(socketPath))
    ensurePrivateDir(dirname(this.opts.lockFile))
    await this.acquireLock()
    try {
      const state = await probeSocket(socketPath)
      if (state === 'live') throw new OfficematesError('conflict', 'an Officemates daemon is already running')
      if (state === 'stale' || state === 'error') {
        try {
          unlinkSync(socketPath)
          log.info('removed a stale daemon socket')
        } catch {}
      }
      const server = createServer((socket) => this.onConnection(socket))
      server.on('error', (e) => log.error('ipc server error', { error: e.message }))
      await new Promise<void>((resolve, reject) => {
        const onError = (e: Error) => reject(e)
        server.once('error', onError)
        // The bind happens synchronously inside listen(), so the umask covers the socket file.
        const old = process.umask(0o177)
        try {
          server.listen(socketPath, () => {
            server.off('error', onError)
            resolve()
          })
        } finally {
          process.umask(old)
        }
      })
      chmodSync(socketPath, 0o600)
      this.server = server
      writeFileSync(this.opts.pidFile, `${process.pid}\n`, { mode: 0o600 })
    } catch (e) {
      this.releaseLock()
      throw e
    }
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    for (const c of this.conns) {
      c.markClosed()
      c.socket.destroy()
    }
    this.conns.clear()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    try {
      unlinkSync(this.opts.socketPath)
    } catch {}
    try {
      if (readFileSync(this.opts.pidFile, 'utf8').trim() === String(process.pid))
        unlinkSync(this.opts.pidFile)
    } catch {}
    this.releaseLock()
  }

  /** Writes a response. For a Handoff, reports whether it reached the client's socket. */
  respond(conn: IpcConn, id: number, result: unknown): void {
    if (result instanceof Handoff) {
      this.write(conn, { id, ok: true, result: result.result }, result.done)
      return
    }
    this.write(conn, { id, ok: true, result })
  }

  private write(conn: IpcConn, msg: IpcResponse, done?: (ok: boolean) => void): void {
    const socket = conn.socket
    if (conn.closed || socket.destroyed || !socket.writable) {
      done?.(false)
      return
    }
    let line = `${JSON.stringify(msg)}\n`
    if (line.length > LIMITS.IPC_LINE_MAX) {
      line = `${JSON.stringify({ id: msg.id, ok: false, error: { code: 'too_large', message: 'response too large' } })}\n`
      socket.write(line)
      done?.(false)
      return
    }
    socket.write(line, (err) => done?.(!err))
  }

  private onConnection(socket: Socket): void {
    const conn = new IpcConn(++this.seq, socket)
    this.conns.add(conn)
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > LIMITS.IPC_LINE_MAX) {
        this.opts.log.warn('ipc client sent an oversized line; disconnecting')
        socket.destroy()
        return
      }
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (line.trim()) this.onLine(conn, line)
        nl = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.conns.delete(conn)
      conn.markClosed()
      this.opts.onClose?.(conn)
    })
  }

  private onLine(conn: IpcConn, line: string): void {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return
    }
    const parsed = IpcRequestSchema.safeParse(raw)
    if (!parsed.success) {
      const id = (raw as { id?: unknown })?.id
      if (typeof id === 'number') {
        this.write(conn, { id, ok: false, error: { code: 'bad_request', message: 'invalid request' } })
      }
      return
    }
    const { id, method, params } = parsed.data
    this.opts.dispatch(method, params, conn).then(
      (result) => this.respond(conn, id, result),
      (e: unknown) => {
        if (!isOfficematesError(e) && !(e instanceof ZodError)) {
          this.opts.log.error('ipc handler failed', {
            method,
            error: e instanceof Error ? (e.stack ?? e.message) : String(e),
          })
        }
        this.write(conn, { id, ok: false, error: errorBody(e) })
      },
    )
  }

  private async acquireLock(): Promise<void> {
    const file = this.opts.lockFile
    if (heldLocks.has(file))
      throw new OfficematesError('conflict', 'an Officemates daemon is already running')
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = openSync(file, 'wx', 0o600)
        writeSync(fd, `${process.pid}\n`)
        closeSync(fd)
        this.lockHeld = true
        heldLocks.add(file)
        return
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      let holder = 0
      let ageMs = Number.POSITIVE_INFINITY
      try {
        holder = Number.parseInt(readFileSync(file, 'utf8').trim(), 10)
        ageMs = Date.now() - statSync(file).mtimeMs
      } catch {}
      if (holder > 0 && holder !== process.pid && pidAlive(holder)) {
        if ((await probeSocket(this.opts.socketPath)) === 'live') {
          throw new OfficematesError('conflict', `an Officemates daemon is already running (pid ${holder})`)
        }
        // Another daemon may be between taking the lock and listening; a lock this old is stale (pid reuse).
        if (ageMs < 15_000) throw new OfficematesError('conflict', 'another Officemates daemon is starting')
      }
      try {
        unlinkSync(file)
      } catch {}
    }
    throw new OfficematesError('conflict', 'could not take the daemon lock')
  }

  private releaseLock(): void {
    if (!this.lockHeld) return
    this.lockHeld = false
    heldLocks.delete(this.opts.lockFile)
    try {
      if (readFileSync(this.opts.lockFile, 'utf8').trim() === String(process.pid))
        unlinkSync(this.opts.lockFile)
    } catch {}
  }
}
