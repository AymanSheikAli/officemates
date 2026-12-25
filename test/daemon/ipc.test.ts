import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isDaemonAlive, startDaemon } from '../../src/daemon'
import { saveMachineConfig } from '../../src/shared/config'
import { deviceIdFor, generateKeyPair } from '../../src/shared/crypto'
import type { HelloResult, HookResult } from '../../src/shared/ipc'
import { IpcClient } from '../../src/shared/ipc-client'
import { daemonSocketPath, homePaths } from '../../src/shared/paths'
import { FAST_TUNABLES, MemoryLogger, startTestDaemon, type TestDaemon, tempDir, waitFor } from './helpers'

/** A joined home whose hub does not exist: the daemon runs, the link keeps retrying. */
function offlineHome(): string {
  const home = tempDir('omc-')
  const paths = homePaths(home)
  const kp = generateKeyPair()
  writeFileSync(paths.key, kp.privateKeyPem, { mode: 0o600 })
  saveMachineConfig(paths.config, {
    version: 1,
    hubUrl: 'http://127.0.0.1:9',
    hubId: 'h_nowhere',
    hubPublicKey: generateKeyPair().publicKey,
    deviceId: deviceIdFor(kp.publicKey),
    name: 'lonely',
    pairedAt: 0,
    policy: { maxLevel: 'collaborate', operatorTrust: 'peer', remoteApprovals: 'off' },
    shareActivity: 'full',
    autoJoin: 'all',
    insecure: false,
  })
  return home
}

function rawCall(socketPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = createConnection(socketPath)
    let buf = ''
    s.setEncoding('utf8')
    s.on('data', (d: string) => {
      buf += d
      if (buf.includes('\n')) {
        s.destroy()
        resolve(buf.trim())
      }
    })
    s.on('error', reject)
    s.on('connect', () => s.write(line))
    setTimeout(() => {
      s.destroy()
      resolve(buf.trim())
    }, 1000)
  })
}

describe('daemon IPC', () => {
  const running: TestDaemon[] = []
  afterEach(async () => {
    for (const d of running.splice(0)) await d.stop().catch(() => {})
  })

  it('listens on a 0600 socket inside a 0700 directory and answers hello', async () => {
    const d = await startTestDaemon(offlineHome())
    running.push(d)
    const sock = d.handle.socketPath
    expect(statSync(sock).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(sock)).mode & 0o777).toBe(0o700)
    const c = await IpcClient.connect(sock)
    const hello = await c.call<HelloResult>('hello', { client: 'cli', version: 'test' })
    expect(hello).toMatchObject({
      deviceId: d.handle.deviceId,
      machine: 'lonely',
      hubUrl: 'http://127.0.0.1:9',
      connected: false,
    })
    c.close()
    expect(await isDaemonAlive(d.home)).toBe(true)
  })

  it('refuses a second daemon for the same home and frees the home on close', async () => {
    const home = offlineHome()
    const d = await startTestDaemon(home)
    await expect(startDaemon({ home, logger: new MemoryLogger(), tunables: FAST_TUNABLES })).rejects.toThrow(
      /already running/,
    )
    await d.stop()
    expect(await isDaemonAlive(home)).toBe(false)
    const again = await startTestDaemon(home)
    running.push(again)
    expect(await isDaemonAlive(home)).toBe(true)
  })

  it('replaces a stale socket left by a crashed daemon', async () => {
    const home = offlineHome()
    const sock = daemonSocketPath(home)
    mkdirSync(dirname(sock), { recursive: true, mode: 0o700 })
    // A socket file nobody listens on (the server closed without unlinking it, like a SIGKILL).
    const s = createServer()
    await new Promise<void>((r) => s.listen(sock, () => r()))
    const { unlinkSync, linkSync } = await import('node:fs')
    const keep = `${sock}.keep`
    linkSync(sock, keep)
    await new Promise<void>((r) => s.close(() => r()))
    linkSync(keep, sock)
    unlinkSync(keep)
    const d = await startTestDaemon(home)
    running.push(d)
    expect(await isDaemonAlive(home)).toBe(true)
    expect(d.log.text()).toContain('removed a stale daemon socket')
  })

  it('answers unknown methods and invalid params with errors, keeps the connection', async () => {
    const d = await startTestDaemon(offlineHome())
    running.push(d)
    const c = await IpcClient.connect(d.handle.socketPath)
    await expect(c.call('nope', {})).rejects.toMatchObject({ code: 'not_found' })
    await expect(c.call('agent.register', { vendor: 'claude-code' })).rejects.toMatchObject({
      code: 'bad_request',
    })
    await expect(c.call('tool', { agentId: 'bad', name: 'x', args: {} })).rejects.toMatchObject({
      code: 'bad_request',
    })
    expect(await c.call('status', {})).toMatchObject({ connected: false, device: { name: 'lonely' } })
    c.close()
    expect(await rawCall(d.handle.socketPath, '{"id":7,"method":5}\n')).toBe(
      '{"id":7,"ok":false,"error":{"code":"bad_request","message":"invalid request"}}',
    )
    expect(
      await rawCall(d.handle.socketPath, 'not json\n{"id":8,"method":"status","params":{}}\n'),
    ).toContain('"id":8')
  })

  it('never fails a hook: invalid hook params become a no-op', async () => {
    const d = await startTestDaemon(offlineHome())
    running.push(d)
    const c = await IpcClient.connect(d.handle.socketPath)
    expect(await c.call<HookResult>('hook', { event: 'Stop' })).toEqual({ exitCode: 0, stdout: '{}' })
    expect(await c.call<HookResult>('listen', { pid: 'x' })).toEqual({ exitCode: 0 })
    // Unknown session, nothing to create from: a quiet no-op.
    expect(
      await c.call<HookResult>('hook', {
        vendor: 'claude-code',
        event: 'Stop',
        payload: {},
        via: 'command',
        pid: process.pid,
        ppid: 1,
        env: {},
      }),
    ).toEqual({ exitCode: 0, stdout: '{}' })
    c.close()
  })

  it('stops on shutdown from the CLI, not from an MCP client', async () => {
    const d = await startTestDaemon(offlineHome())
    const mcp = await IpcClient.connect(d.handle.socketPath)
    await mcp.call('hello', { client: 'mcp', version: 't' })
    await expect(mcp.call('shutdown', {})).rejects.toMatchObject({ code: 'forbidden' })
    mcp.close()
    const cli = await IpcClient.connect(d.handle.socketPath)
    await cli.call('hello', { client: 'cli', version: 't' })
    expect(await cli.call('shutdown', {})).toEqual({ ok: true })
    await waitFor(async () => !(await isDaemonAlive(d.home)), 3000, 'daemon stopped')
    cli.close()
  })

  it('refuses to start before the machine joined a hub', async () => {
    await expect(startDaemon({ home: tempDir('omx-'), logger: new MemoryLogger() })).rejects.toThrow(
      /has not joined an office/,
    )
  })

  it('refuses a key that does not match config.json and tightens loose key permissions', async () => {
    const home = offlineHome()
    const paths = homePaths(home)
    const { chmodSync } = await import('node:fs')
    chmodSync(paths.key, 0o644)
    const d = await startTestDaemon(home)
    expect(statSync(paths.key).mode & 0o777).toBe(0o600)
    expect(d.log.text()).toContain('permissions tightened')
    await d.stop()
    writeFileSync(paths.key, generateKeyPair().privateKeyPem, { mode: 0o600 })
    await expect(startDaemon({ home, logger: new MemoryLogger() })).rejects.toThrow(/does not belong/)
  })

  it('drops a client that sends an oversized line', async () => {
    const d = await startTestDaemon(offlineHome())
    running.push(d)
    const closed = await new Promise<boolean>((resolve) => {
      const s = createConnection(d.handle.socketPath)
      s.on('close', () => resolve(true))
      s.on('error', () => {})
      s.on('connect', () => {
        // Just over the 4 MB line limit, with no newline.
        const chunk = 'x'.repeat(64 * 1024)
        for (let i = 0; i < 70; i++) s.write(chunk)
      })
      setTimeout(() => resolve(false), 20_000)
    })
    expect(closed).toBe(true)
    expect(await isDaemonAlive(d.home)).toBe(true)
  })
})
