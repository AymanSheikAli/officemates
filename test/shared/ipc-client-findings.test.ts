import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IpcClient } from '../../src/shared/ipc-client'

// Regression tests for the review finding "the /tmp socket fallback trusts any socket at a predictable
// path": clients check that the socket and its directory are private to this user before connecting.

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

/** A short private base dir (unix socket paths are limited to ~104 bytes). */
function base(): string {
  const dir = mkdtempSync(join(tmpdir().length < 40 ? tmpdir() : '/tmp', 'omsk-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function listen(path: string): Promise<Server> {
  const server = createServer((s) => s.end())
  await new Promise<void>((r) => server.listen(path, r))
  cleanups.push(() => server.close())
  return server
}

describe('finding: IPC clients refuse sockets that are not private to this user', () => {
  it('connects to a socket in a private directory', async () => {
    const dir = join(base(), 'run')
    mkdirSync(dir, { mode: 0o700 })
    await listen(join(dir, 'daemon.sock'))
    const c = await IpcClient.connect(join(dir, 'daemon.sock'))
    c.close()
  })

  it('refuses a socket whose directory other users can enter or write', async () => {
    const dir = join(base(), 'run')
    mkdirSync(dir, { mode: 0o700 })
    chmodSync(dir, 0o777)
    await listen(join(dir, 'daemon.sock'))
    await expect(IpcClient.connect(join(dir, 'daemon.sock'))).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('refuses a socket path that is a symlink', async () => {
    const b = base()
    const real = join(b, 'real')
    mkdirSync(real, { mode: 0o700 })
    await listen(join(real, 'daemon.sock'))
    const dir = join(b, 'run')
    mkdirSync(dir, { mode: 0o700 })
    symlinkSync(join(real, 'daemon.sock'), join(dir, 'daemon.sock'))
    await expect(IpcClient.connect(join(dir, 'daemon.sock'))).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('refuses a socket directory that is a symlink', async () => {
    const b = base()
    const real = join(b, 'real')
    mkdirSync(real, { mode: 0o700 })
    await listen(join(real, 'daemon.sock'))
    symlinkSync(real, join(b, 'run'))
    await expect(IpcClient.connect(join(b, 'run', 'daemon.sock'))).rejects.toMatchObject({
      code: 'unavailable',
    })
  })
})
