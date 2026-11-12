import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkHubUrl, isPrivateHost, joinHub, waitForApproval } from '../../src/cli/join'
import { type HubHandle, startHub } from '../../src/hub'
import { hubIdFor } from '../../src/hub/identity'
import { loadMachineConfig } from '../../src/shared/config'
import { deviceIdFor, generateKeyPair } from '../../src/shared/crypto'
import { joinCommandFor } from '../../src/shared/hosts'
import { silentLogger } from '../../src/shared/log'
import { CLI, cleanEnv, ROOT, runCli } from './helpers'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

function temp(prefix = 'om-join-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

async function hub(): Promise<HubHandle> {
  const dataDir = temp('om-hubdata-')
  const h = await startHub({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    logger: silentLogger,
    webDir: join(dataDir, 'none'),
  })
  cleanups.push(() => h.close())
  return h
}

async function fakeHub(answer: (path: string) => { status: number; body: unknown }): Promise<string> {
  const server: Server = createServer((req, res) => {
    const a = answer(req.url ?? '/')
    res.writeHead(a.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(a.body))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('hub URL checks', () => {
  it('knows private and local hosts', () => {
    for (const h of [
      'localhost',
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.1',
      '192.168.1.20',
      '100.64.0.1',
      'box.tail1234.ts.net',
      'mac.local',
      '[::1]',
      'fd12:3456::1',
      'fe80::1',
    ]) {
      expect(isPrivateHost(h), h).toBe(true)
    }
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', '192.169.0.1']) {
      expect(isPrivateHost(h), h).toBe(false)
    }
  })

  it('allows https anywhere, http only on private networks unless --insecure', () => {
    expect(checkHubUrl('https://hub.example.com/some/path', false)).toEqual({
      url: 'https://hub.example.com',
      insecure: false,
    })
    expect(checkHubUrl('hub.example.com', false).url).toBe('https://hub.example.com')
    // Review finding: a LAN (RFC 1918, link-local, .local) is not a trusted path; only loopback and
    // Tailscale are. Anything else needs --insecure.
    for (const u of [
      'http://192.168.1.5:7777',
      'http://mac.local:7777',
      'http://10.0.0.2',
      'http://169.254.1.1',
    ]) {
      expect(() => checkHubUrl(u, false), u).toThrow(/refusing plain http/)
      expect(checkHubUrl(u, true).insecure, u).toBe(true)
    }
    for (const u of [
      'http://localhost:7777',
      'http://127.0.0.1:7777',
      'http://100.101.102.103:7777',
      'http://box.tail1234.ts.net',
    ]) {
      expect(checkHubUrl(u, false), u).toEqual({ url: new URL(u).origin, insecure: false })
    }
    expect(joinCommandFor('http://192.168.1.5:7777', 'ABCD-EFGH-JK')).toBe(
      'officemates join http://192.168.1.5:7777 ABCD-EFGH-JK --insecure',
    )
    expect(joinCommandFor('https://hub.example', 'ABCD-EFGH-JK')).toBe(
      'officemates join https://hub.example ABCD-EFGH-JK',
    )
    expect(joinCommandFor('http://localhost:7777', 'ABCD-EFGH-JK')).toBe(
      'officemates join http://localhost:7777 ABCD-EFGH-JK',
    )
    expect(() => checkHubUrl('http://hub.example.com', false)).toThrow(/https/)
    expect(checkHubUrl('http://hub.example.com', true)).toEqual({
      url: 'http://hub.example.com',
      insecure: true,
    })
    expect(() => checkHubUrl('ftp://x', false)).toThrow(/scheme/)
  })
})

describe('joinHub against a real hub', () => {
  it('pairs, pins the hub key and writes a private config', async () => {
    const h = await hub()
    const home = temp()
    const invite = h.createInvite()
    const res = await joinHub({ home, hubUrl: h.url, code: invite.display.toLowerCase(), name: 'Build Box' })
    expect(res.status).toBe('approved')
    const config = loadMachineConfig(join(home, 'config.json'))
    expect(config).toMatchObject({
      hubUrl: h.url,
      hubId: h.hubId,
      hubPublicKey: h.hubPublicKey,
      name: 'build-box',
      insecure: false,
    })
    expect(hubIdFor(config.hubPublicKey)).toBe(config.hubId)
    expect(statSync(join(home, 'device.key')).mode & 0o777).toBe(0o600)
    expect(statSync(join(home, 'config.json')).mode & 0o777).toBe(0o600)
    expect(res.hubFingerprint).toMatch(/^[0-9a-z]{4}(-[0-9a-z]{4}){3}$/)

    await expect(joinHub({ home, hubUrl: h.url, code: h.createInvite().display })).rejects.toThrow(
      /already joined/,
    )
    const again = await joinHub({ home, hubUrl: h.url, code: h.createInvite().display, force: true })
    expect(again.config.deviceId).not.toBe(config.deviceId)
  })

  it('waits for the operator when the invite needs approval', async () => {
    const h = await hub()
    const home = temp()
    const res = await joinHub({ home, hubUrl: h.url, code: h.createInvite({ autoApprove: false }).display })
    expect(res.status).toBe('pending')
    setTimeout(() => h.approveDevice(res.config.deviceId), 300)
    const outcome = await waitForApproval(h.url, res.config.deviceId, res.key, {
      timeoutMs: 5_000,
      intervalMs: 100,
    })
    expect(outcome).toBe('approved')
  })

  it('explains used, unknown and malformed codes', async () => {
    const h = await hub()
    const code = h.createInvite().display
    await joinHub({ home: temp(), hubUrl: h.url, code })
    await expect(joinHub({ home: temp(), hubUrl: h.url, code })).rejects.toThrow(/already used/)
    await expect(joinHub({ home: temp(), hubUrl: h.url, code: 'ZZZZ-ZZZZ-ZZ' })).rejects.toThrow(
      /did not accept/,
    )
    await expect(joinHub({ home: temp(), hubUrl: h.url, code: 'short' })).rejects.toThrow(
      /not an invite code/,
    )
  })
})

describe('joinHub against a misbehaving hub', () => {
  it('refuses a hub whose id does not match its key, or that answers for another device', async () => {
    const hubKey = generateKeyPair().publicKey
    const url = await fakeHub(() => ({
      status: 200,
      body: {
        deviceId: deviceIdFor(generateKeyPair().publicKey),
        status: 'approved',
        hub: { id: 'h_0000000000000000', name: 'evil', publicKey: hubKey, version: '1' },
      },
    }))
    await expect(joinHub({ home: temp(), hubUrl: url, code: 'ABCD-EFGH-JK' })).rejects.toThrow(
      /identity does not match/,
    )
    const url2 = await fakeHub(() => ({
      status: 200,
      body: {
        deviceId: deviceIdFor(generateKeyPair().publicKey),
        status: 'approved',
        hub: { id: hubIdFor(hubKey), name: 'h', publicKey: hubKey, version: '1' },
      },
    }))
    await expect(joinHub({ home: temp(), hubUrl: url2, code: 'ABCD-EFGH-JK' })).rejects.toThrow(
      /different device key/,
    )
  })

  it('turns hub error codes into actionable messages', async () => {
    const url = await fakeHub(() => ({
      status: 410,
      body: { error: { code: 'expired', message: 'this invite code has expired; ask for a new one' } },
    }))
    await expect(joinHub({ home: temp(), hubUrl: url, code: 'ABCD-EFGH-JK' })).rejects.toThrow(/expired/)
    const conflict = await fakeHub(() => ({
      status: 409,
      body: { error: { code: 'conflict', message: 'this device key is already registered' } },
    }))
    await expect(joinHub({ home: temp(), hubUrl: conflict, code: 'ABCD-EFGH-JK' })).rejects.toThrow(
      /already registered/,
    )
    await expect(
      joinHub({ home: temp(), hubUrl: 'http://127.0.0.1:9', code: 'ABCD-EFGH-JK' }),
    ).rejects.toThrow(/could not reach/)
  })
})

describe('hub, invite and join through the CLI', () => {
  it('starts a hub, prints the login link, invites a machine that then joins, rotates the token', async () => {
    const dataDir = temp('om-hubcli-')
    const env = cleanEnv({ OFFICEMATES_HUB_DATA: dataDir })
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', CLI, 'hub', '--port', '0', '--name', 'test office'],
      {
        cwd: ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    cleanups.push(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    })
    let stdout = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString()
    })
    const deadline = Date.now() + 20_000
    while (!/Stop with Ctrl-C/.test(stdout) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50))
    const login = /(http:\/\/localhost:\d+\/login#t=\S+)/.exec(stdout)?.[1]
    expect(login).toBeDefined()
    const base = new URL(login as string).origin
    expect((await fetch(`${base}/healthz`)).status).toBe(200)
    expect(stdout).toMatch(/only listens on this computer/)

    const invite = await runCli(['invite', '--ttl', '5'], { env })
    expect(invite.code).toBe(0)
    const code = /Invite code: (\S+)/.exec(invite.stdout)?.[1]
    expect(invite.stdout).toContain(`officemates join ${base} ${code}`)

    const home = temp()
    const join1 = await runCli(
      ['join', base, code as string, '--no-daemon', '--no-setup', '--name', 'laptop'],
      {
        env: cleanEnv({
          OFFICEMATES_HOME: home,
          OFFICEMATES_CLAUDE_BIN: '/nonexistent',
          OFFICEMATES_CODEX_BIN: '/nonexistent',
        }),
      },
    )
    expect(join1.code).toBe(0)
    expect(join1.stdout).toMatch(/Joined hub 'test office'/)
    expect(join1.stdout).toMatch(/Hub key fingerprint/)
    expect(join1.stdout).toMatch(/Claude Code was not found/)
    expect(existsSync(join(home, 'config.json'))).toBe(true)

    const rotated = await runCli(['hub', 'token', '--rotate'], { env })
    expect(rotated.code).toBe(0)
    const newLink = /(http:\/\/localhost:\d+\/login#t=\S+)/.exec(rotated.stdout)?.[1]
    expect(newLink).toBeDefined()
    expect(newLink).not.toBe(login)

    child.kill('SIGTERM')
    const code2 = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
    expect(code2).toBe(0)
    expect(readFileSync(join(dataDir, 'cli-hub.json'), 'utf8')).toContain('"host": "127.0.0.1"')
  })

  it('reports usage errors with exit code 2', async () => {
    const res = await runCli(['join', 'https://hub.example.com'])
    expect(res.code).toBe(2)
    expect(res.stderr).toMatch(/needs the hub URL and the invite code/)
    const bad = await runCli(['invite', '--ttl', 'soon'])
    expect(bad.code).toBe(2)
  })
})
