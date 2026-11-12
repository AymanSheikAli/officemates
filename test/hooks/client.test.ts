import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runListen } from '../../src/hooks/client'
import { homePaths } from '../../src/shared/paths'

// The idle listener runs once per Stop. Without a daemon it must not linger: a parked process per
// turn would pile up and keep a stream-json `claude -p` alive.

let home: string
const servers: Server[] = []

function joinedHome(): void {
  writeFileSync(homePaths(home).config, '{}\n')
}

/** A stand-in daemon on the home's socket. `answer` decides what each `listen` call gets. */
function fakeDaemon(answer: (socket: Socket) => void): Promise<Server> {
  const path = homePaths(home).socket
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  rmSync(path, { force: true })
  const server = createServer((socket) => {
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.once('data', () => answer(socket))
  })
  servers.push(server)
  return new Promise((resolve) => server.listen(path, () => resolve(server)))
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'om-hookc-'))
  vi.stubEnv('OFFICEMATES_HOME', home)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const s of servers.splice(0)) await closeServer(s).catch(() => {})
  rmSync(home, { recursive: true, force: true })
  rmSync(dirname(homePaths(home).socket), { recursive: true, force: true })
})

describe('idle listener without a daemon', () => {
  it('exits 0 at once when the machine never joined a hub', async () => {
    const started = Date.now()
    await expect(runListen({ session_id: 's1' })).resolves.toBe(0)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('gives up after a short window when the daemon never answers', async () => {
    joinedHome()
    const started = Date.now()
    await expect(runListen({ session_id: 's1' }, { neverConnectedMs: 300 })).resolves.toBe(0)
    const took = Date.now() - started
    expect(took).toBeGreaterThanOrEqual(250)
    expect(took).toBeLessThan(3000)
  })

  it('keeps trying after losing a daemon and wakes when the restarted daemon has news', async () => {
    joinedHome()
    const writes: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk))
      return true
    })
    // First daemon accepts the listener, then dies mid-wait.
    let first: Server | undefined
    first = await fakeDaemon((socket) => {
      socket.destroy()
      if (first) void closeServer(first)
      first = undefined
      // The restarted daemon answers with a wake after a moment.
      setTimeout(() => {
        void fakeDaemon((s) => {
          s.write(`${JSON.stringify({ id: 1, ok: true, result: { exitCode: 2, stderr: 'wake text' } })}\n`)
        })
      }, 400)
    })
    await expect(
      runListen({ session_id: 's1' }, { neverConnectedMs: 100, reconnectMs: 10_000 }),
    ).resolves.toBe(2)
    expect(writes.join('')).toContain('wake text')
  })

  it('stops retrying once a lost daemon stays away past the reconnect window', async () => {
    joinedHome()
    let server: Server | undefined
    server = await fakeDaemon((socket) => {
      socket.destroy()
      if (server) void closeServer(server)
      server = undefined
    })
    const started = Date.now()
    await expect(runListen({ session_id: 's1' }, { neverConnectedMs: 100, reconnectMs: 600 })).resolves.toBe(
      0,
    )
    expect(Date.now() - started).toBeLessThan(4000)
  })
})
