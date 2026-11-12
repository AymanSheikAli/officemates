import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { dbPath, HubDb } from '../../src/hub/db'
import { hostAllowlist, hostnameOf, isLoopbackBind, isSecureRequest, selfOrigin } from '../../src/hub/http'
import { databaseClass, loadSqlite } from '../../src/hub/sqlite'
import {
  authedRawSocket,
  closeCode,
  login,
  rawDeviceSocket,
  startTestHub,
  TestDevice,
  type TestHub,
  UiClient,
} from './helpers'

// SPEC 13.7: DNS-rebinding guard, upgrade checks, socket error handling and node:sqlite portability.

let hub: TestHub | undefined
const dirs: string[] = []

afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** GET with an arbitrary Host header (fetch does not let a caller set one). */
function get(
  url: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: u.hostname, port: u.port, path, method: 'GET', headers },
      (res: IncomingMessage) => {
        let body = ''
        res.on('data', (c: Buffer) => {
          body += c.toString()
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

/** Status of a WebSocket upgrade attempt: 101 when it opened, else the HTTP status the hub answered. */
function upgradeStatus(url: string, headers: Record<string, string>, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, ...(origin ? { origin } : {}) })
    ws.once('open', () => {
      ws.close()
      resolve(101)
    })
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0)
      ws.terminate()
    })
    ws.once('error', (e) => {
      if (ws.readyState !== WebSocket.CLOSED) reject(e)
    })
  })
}

describe('Host allowlist (DNS rebinding)', () => {
  it('answers only to local names when bound to loopback', async () => {
    hub = await startTestHub()
    const port = new URL(hub.url).port
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST.:${port}`, `[::1]:${port}`]) {
      expect((await get(hub.url, '/healthz', { host })).status, host).toBe(200)
    }
    expect((await get(hub.url, '/healthz', { host: `office.localhost:${port}` })).status).toBe(200)
    const refused = await get(hub.url, '/api/session', { host: `attacker.example:${port}` })
    expect(refused.status).toBe(403)
    expect(JSON.parse(refused.body).error.message).toContain('--public-url')
    expect((await get(hub.url, '/', { host: `127.0.0.1.nip.io:${port}` })).status).toBe(403)

    const cookie = await login(hub)
    const ws = `${hub.url.replace(/^http/, 'ws')}`
    const evil = `http://attacker.example:${port}`
    expect(await upgradeStatus(`${ws}/ws/ui`, { cookie, host: `attacker.example:${port}` }, evil)).toBe(403)
    expect(await upgradeStatus(`${ws}/ws/device`, { host: `attacker.example:${port}` })).toBe(403)
    expect(await upgradeStatus(`${ws}/ws/ui`, { cookie }, hub.url)).toBe(101)
  })

  it('also accepts the public URL’s host, and anything when bound to all interfaces', async () => {
    hub = await startTestHub({ publicUrl: 'https://office.example.com' })
    const port = new URL(hub.url).port
    expect((await get(hub.url, '/healthz', { host: 'office.example.com' })).status).toBe(200)
    expect((await get(hub.url, '/healthz', { host: `other.example:${port}` })).status).toBe(403)
    await hub.stop()

    hub = await startTestHub({ host: '0.0.0.0' })
    expect((await get(hub.url, '/healthz', { host: 'anything.example' })).status).toBe(200)
  })

  it('parses Host headers and bind addresses', () => {
    expect(hostnameOf('Example.COM:7777')).toBe('example.com')
    expect(hostnameOf('[::1]:7777')).toBe('::1')
    expect(hostnameOf('localhost.')).toBe('localhost')
    expect(hostnameOf('[::1')).toBeUndefined()
    expect(hostnameOf(':80')).toBeUndefined()
    expect(isLoopbackBind('127.0.0.1')).toBe(true)
    expect(isLoopbackBind('127.8.0.1')).toBe(true)
    expect(isLoopbackBind('::1')).toBe(true)
    expect(isLoopbackBind('localhost')).toBe(true)
    expect(isLoopbackBind('0.0.0.0')).toBe(false)
    expect(isLoopbackBind('192.168.1.5')).toBe(false)
    expect(hostAllowlist('0.0.0.0', undefined)).toBeUndefined()
    const ok = hostAllowlist('127.0.0.1', 'https://[fd00::1]:8443/office') ?? (() => false)
    expect(ok('[fd00::1]:8443')).toBe(true)
    expect(ok('127.0.0.2:7777')).toBe(true)
    expect(ok(undefined)).toBe(true)
    expect(ok('localhost.attacker.example')).toBe(false)
    expect(ok('')).toBe(false)
  })
})

describe('WebSocket upgrades', () => {
  it('refuses device sockets opened by a web page', async () => {
    hub = await startTestHub()
    const url = `${hub.url.replace(/^http/, 'ws')}/ws/device`
    expect(await upgradeStatus(url, {}, 'https://attacker.example')).toBe(403)
    expect(await upgradeStatus(url, {}, hub.url)).toBe(403)
    // Real machines send no Origin and keep working.
    const dev = await TestDevice.online(hub, 'macbook-pro')
    expect(dev.connected).toBe(true)
    await dev.disconnect()
  })

  it('closes a socket that sends an oversized frame and keeps serving everyone else', async () => {
    hub = await startTestHub()
    const ui = await UiClient.connect(hub, await login(hub))
    await ui.wait('snapshot')
    ui.ws.send('x'.repeat(300 * 1024))
    expect(await ui.waitClosed()).toBe(1009)

    // Before the handshake a socket may not send more than a small auth frame: it is cut off at once
    // (1009 when the frame header already announces too much, 1006 when the hub drops it mid-frame).
    const { ws } = await rawDeviceSocket(hub)
    const closed = closeCode(ws)
    ws.send('y'.repeat(2_200_000))
    expect([1006, 1009]).toContain(await closed)
    // An authenticated machine gets the protocol's "message too big".
    const big = await TestDevice.paired(hub, 'big-sender')
    const authed = await authedRawSocket(hub, big)
    const tooBig = closeCode(authed.ws)
    authed.ws.send('y'.repeat(2_200_000))
    expect(await tooBig).toBe(1009)

    expect((await get(hub.url, '/healthz', {})).status).toBe(200)
    const again = await UiClient.connect(hub, await login(hub))
    await again.wait('snapshot')
    again.close()
    const dev = await TestDevice.online(hub, 'macbook-pro')
    await dev.disconnect()
  })
})

describe('X-Forwarded-Proto', () => {
  const fakeReq = (remoteAddress: string, headers: Record<string, string>) =>
    ({ socket: { remoteAddress }, headers }) as unknown as IncomingMessage

  it('counts only when it comes from a trusted proxy', () => {
    const https = { 'x-forwarded-proto': 'https', host: 'office.example.com' }
    expect(isSecureRequest(fakeReq('127.0.0.1', https))).toBe(true)
    expect(isSecureRequest(fakeReq('203.0.113.9', https))).toBe(false)
    expect(isSecureRequest(fakeReq('203.0.113.9', https), true)).toBe(false)
    // The bundled Caddy container talks to the hub from a private address; trusted behind a public URL only.
    expect(isSecureRequest(fakeReq('172.18.0.3', https))).toBe(false)
    expect(isSecureRequest(fakeReq('172.18.0.3', https), true)).toBe(true)
    expect(selfOrigin(fakeReq('203.0.113.9', https))).toBe('http://office.example.com')
    expect(selfOrigin(fakeReq('::ffff:127.0.0.1', https))).toBe('https://office.example.com')
  })
})

describe('node:sqlite portability', () => {
  it('opens the database under its Node 26 name when that exists', () => {
    const mod = loadSqlite()
    expect(databaseClass(mod)).toBe(mod.DatabaseSync)
    class Database {}
    const renamed = { ...mod, Database } as unknown as typeof mod
    expect(databaseClass(renamed)).toBe(Database)
  })

  it('sets WAL, NORMAL sync, a busy timeout and foreign keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'om-hub-'))
    dirs.push(dir)
    const db = HubDb.open(dir, { create: true })
    db.close()
    const raw = new (databaseClass())(dbPath(dir))
    try {
      expect(raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      // busy_timeout, synchronous and foreign_keys are per connection: check HubDb's own.
    } finally {
      raw.close()
    }
    const again = HubDb.open(dir, { create: false })
    try {
      const pragma = (name: string) =>
        (again as unknown as { all(sql: string): Record<string, unknown>[] }).all(`PRAGMA ${name}`)[0]
      expect(pragma('busy_timeout')).toEqual({ timeout: 5000 })
      expect(pragma('synchronous')).toEqual({ synchronous: 1 })
      expect(pragma('foreign_keys')).toEqual({ foreign_keys: 1 })
    } finally {
      again.close()
    }
  })

  it('adds the delivery stall marker to a database made before it existed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'om-hub-'))
    dirs.push(dir)
    HubDb.open(dir, { create: true }).close()
    const raw = new (databaseClass())(dbPath(dir))
    raw.exec('DROP INDEX deliveries_waiting')
    raw.exec('ALTER TABLE deliveries DROP COLUMN stalled_at')
    raw.close()
    const db = HubDb.open(dir, { create: false })
    try {
      expect(db.markStalledDeliveries(Date.now(), Date.now(), false)).toEqual([])
      expect(db.getMeta('schema_version')).toBe('1')
    } finally {
      db.close()
    }
    // Opening it again (or from a second process) leaves it as it is.
    HubDb.open(dir, { create: false }).close()
  })
})
