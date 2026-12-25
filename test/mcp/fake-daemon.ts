import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { homePaths } from '../../src/shared/paths'
import { pidAlive } from '../../src/shared/process'
import { jsonLines } from '../json-lines'

// An in-process stand-in for the daemon's NDJSON IPC socket. Tests script answers per method and
// inspect every request.

export interface FakeCall {
  method: string
  params: Record<string, unknown>
  conn: number
  at: number
}

export type FakeHandler = (params: Record<string, unknown>, call: FakeCall) => unknown | Promise<unknown>

export const FAKE_AGENT_ID = 'a_0123456789abcdef'

export const DEFAULT_HANDLERS: Record<string, FakeHandler> = {
  hello: () => ({
    daemonVersion: 'test',
    deviceId: 'd_0123456789abcdef',
    machine: 'testbox',
    hubUrl: 'http://hub.test',
    connected: true,
  }),
  'agent.register': (p) => ({
    agentId: typeof p.agentId === 'string' ? p.agentId : FAKE_AGENT_ID,
    name: 'tester',
    handle: 'tester@testbox',
    machine: 'testbox',
    intro: 'Colleagues online: frontend@macbook (claude-code).',
  }),
  'agent.unregister': () => ({}),
  tool: (p) => ({ text: `ok ${String(p.name)}` }),
  hook: () => ({ exitCode: 0, stdout: '{}' }),
  status: () => ({ connected: true, agents: [] }),
  'resident.wait': () => ({ messages: [] }),
}

export class FakeDaemon {
  readonly calls: FakeCall[] = []
  readonly handlers: Record<string, FakeHandler>
  private server: Server | undefined
  private readonly sockets = new Set<Socket>()
  private connSeq = 0
  private waiters: Array<{ pred: (c: FakeCall) => boolean; resolve: (c: FakeCall) => void }> = []

  constructor(
    readonly home: string,
    handlers: Record<string, FakeHandler> = {},
  ) {
    this.handlers = { ...DEFAULT_HANDLERS, ...handlers }
  }

  get socketPath(): string {
    return homePaths(this.home).socket
  }

  async start(): Promise<this> {
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 })
    try {
      unlinkSync(this.socketPath)
    } catch {}
    this.server = createServer((socket) => this.onConnection(socket))
    await new Promise<void>((resolve) => this.server?.listen(this.socketPath, resolve))
    chmodSync(this.socketPath, 0o600)
    return this
  }

  /** Open client connections. */
  get connections(): number {
    return this.sockets.size
  }

  /** Simulates a daemon restart: every client connection drops, the socket stays. */
  dropConnections(): void {
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
  }

  async stop(): Promise<void> {
    this.dropConnections()
    const server = this.server
    this.server = undefined
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    try {
      unlinkSync(this.socketPath)
    } catch {}
  }

  callsOf(method: string): FakeCall[] {
    return this.calls.filter((c) => c.method === method)
  }

  waitFor(
    method: string,
    pred: (c: FakeCall) => boolean = () => true,
    timeoutMs = 10_000,
  ): Promise<FakeCall> {
    const hit = this.calls.find((c) => c.method === method && pred(c))
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== done)
        reject(new Error(`timed out waiting for ${method}`))
      }, timeoutMs)
      const done = (c: FakeCall) => {
        clearTimeout(timer)
        resolve(c)
      }
      this.waiters.push({ pred: (c) => c.method === method && pred(c), resolve: done })
    })
  }

  private onConnection(socket: Socket): void {
    const conn = ++this.connSeq
    this.sockets.add(socket)
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('error', () => {})
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (line.trim()) void this.onLine(socket, conn, line)
        nl = buffer.indexOf('\n')
      }
    })
  }

  private async onLine(socket: Socket, conn: number, line: string): Promise<void> {
    const req = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> }
    const call: FakeCall = { method: req.method, params: req.params ?? {}, conn, at: Date.now() }
    this.calls.push(call)
    for (const w of [...this.waiters]) {
      if (w.pred(call)) {
        this.waiters = this.waiters.filter((x) => x !== w)
        w.resolve(call)
      }
    }
    const handler = this.handlers[req.method]
    let response: unknown
    try {
      if (!handler) throw Object.assign(new Error(`unknown method ${req.method}`), { code: 'not_found' })
      response = { id: req.id, ok: true, result: await handler(call.params, call) }
    } catch (e) {
      const err = e as { code?: string; message?: string }
      response = {
        id: req.id,
        ok: false,
        error: { code: err.code ?? 'internal', message: err.message ?? 'error' },
      }
    }
    if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`)
  }
}

export function tempHome(prefix = 'om-client-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Marks a temp home as joined (the MCP server only connects when config.json exists). */
export function writeDummyConfig(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(home, 'config.json'),
    `${JSON.stringify(
      {
        version: 1,
        hubUrl: 'http://127.0.0.1:9',
        hubId: 'h_0123456789abcdef',
        hubName: 'test hub',
        hubPublicKey: 'A'.repeat(43),
        deviceId: 'd_0123456789abcdef',
        name: 'testbox',
        pairedAt: Date.now(),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
}

export function removeHome(home: string): void {
  try {
    rmSync(homePaths(home).socket, { force: true })
  } catch {}
  rmSync(home, { recursive: true, force: true })
}

/** The daemons that ran from fixtures/fake-officemates.mjs, in the order in which it wrote them down. */
export function fixtureDaemons(log: string): number[] {
  const records = jsonLines<{ pid: number; kind: string }>(log)
  return records.filter((r) => r.kind === 'run').map((r) => r.pid)
}

export function killFixtureDaemons(log: string): void {
  for (const pid of fixtureDaemons(log)) if (pidAlive(pid)) process.kill(pid, 'SIGTERM')
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
