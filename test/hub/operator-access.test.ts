import { rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createLinkInDataDir, signOutAllInDataDir, startHub } from '../../src/hub'
import { DEVICE_LINK_TTL_MS, hashLoginToken, LOGIN_LINK_TTL_MS } from '../../src/hub/admin'
import { dbPath, HubDb } from '../../src/hub/db'
import { browserLabel, OPEN_LINKS_MAX, SESSION_IDLE_MS, SESSION_MAX_MS } from '../../src/hub/operator-auth'
import { databaseClass } from '../../src/hub/sqlite'
import { generateKeyPair, sha256Hex } from '../../src/shared/crypto'
import { isOfficematesError } from '../../src/shared/errors'
import { hubExposure, joinCommandFor } from '../../src/shared/hosts'
import { silentLogger } from '../../src/shared/log'
import { pairDevice } from '../../src/shared/pair-client'
import { NO_PAGE_KEY, PAGE_KEY_HEADER } from '../../src/shared/protocol'
import { api, login, startTestHub, TestDevice, type TestHub, tempDir, UiClient } from './helpers'

// One-time sign-in links and session control, refusing plain http exposure, invites that need approval, and
// audit rows that name the operator's session and address.

let hub: TestHub | undefined
const devices: TestDevice[] = []
const uis: UiClient[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const u of uis.splice(0)) u.close()
  for (const d of devices.splice(0)) await d.disconnect()
  await hub?.stop()
  hub = undefined
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function setup(opts: Parameters<typeof startTestHub>[0] = {}): Promise<TestHub> {
  hub = await startTestHub(opts)
  return hub
}

const DAY = 24 * 60 * 60_000

function pairBody(code: string, name = 'stranger') {
  return {
    code,
    publicKey: generateKeyPair().publicKey,
    name,
    hostname: `${name}.local`,
    platform: 'linux',
    version: '0.0.0',
  }
}

describe('one-time sign-in links', () => {
  it('signs in once: the same link a second time is refused and says it was used', async () => {
    const h = await setup()
    const token = h.loginToken()
    expect((await api(h, '/api/login', { body: { token } })).status).toBe(200)
    const again = await api<{ error: { code: string; message: string } }>(h, '/api/login', {
      body: { token },
    })
    expect(again.status).toBe(410)
    expect(again.body.error.message).toMatch(/already used/)
    expect(again.body.error.message).toMatch(/officemates hub sign-out-all/)
    // Only a hash is stored.
    expect(h.core.db.getLoginLink(hashLoginToken(token))?.usedAt).not.toBeNull()
    expect(h.core.db.getLoginLink(sha256Hex(token))).toBeUndefined()
  })

  it('is kept when the page is from before an update, which could not use what it gets', async () => {
    const h = await setup()
    const token = h.loginToken()
    const old = await api<{ error: { message: string } }>(h, '/api/login', { body: { token }, pageKey: null })
    expect(old.status).toBe(409)
    expect(old.body.error.message).toMatch(/Reload it/)
    expect((await api(h, '/api/login', { body: { token } })).status).toBe(200)
  })

  it('gives one session to two browsers racing with the same link', async () => {
    const h = await setup()
    const token = h.loginToken()
    const results = await Promise.all(
      // As many as one address may get wrong in a minute.
      Array.from({ length: 10 }, () => api(h, '/api/login', { body: { token } })),
    )
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    expect(results.filter((r) => r.status === 410)).toHaveLength(9)
    expect(h.core.db.listSessions(Date.now())).toHaveLength(1)
  })

  it('expires links from the hub after 60 minutes and links for another device after 10', async () => {
    const h = await setup()
    const cookie = await login(h)
    const cli = h.loginToken()
    const made = await api<{ url: string; expiresAt: number }>(h, '/api/login-links', { body: {}, cookie })
    expect(made.status).toBe(200)
    expect(made.body.expiresAt - Date.now()).toBeGreaterThan(DEVICE_LINK_TTL_MS - 5_000)
    expect(made.body.expiresAt - Date.now()).toBeLessThanOrEqual(DEVICE_LINK_TTL_MS)
    const device = decodeURIComponent(new URL(made.body.url).hash.replace(/^#t=/, ''))
    expect(made.body.url.startsWith(`${h.url}/login#t=`)).toBe(true)
    const realNow = h.core.now
    try {
      h.core.now = () => Date.now() + DEVICE_LINK_TTL_MS + 1_000
      const late = await api<{ error: { message: string } }>(h, '/api/login', { body: { token: device } })
      expect(late.status).toBe(410)
      expect(late.body.error.message).toMatch(/expired/)
      expect((await api(h, '/api/login', { body: { token: cli } })).status).toBe(200)
      h.core.now = () => Date.now() + LOGIN_LINK_TTL_MS + 1_000
      expect((await api(h, '/api/login', { body: { token: h.loginToken() } })).status).toBe(200)
      const old = h.loginToken()
      h.core.now = () => Date.now() + 2 * LOGIN_LINK_TTL_MS + 2_000
      expect((await api(h, '/api/login', { body: { token: old } })).status).toBe(410)
    } finally {
      h.core.now = realNow
    }
  })

  it('caps the unused links the office can hold', async () => {
    const h = await setup()
    const cookie = await login(h)
    // The link the first start printed is still unused, and counts.
    for (let i = h.core.db.countOpenLoginLinks(Date.now()); i < OPEN_LINKS_MAX; i++) {
      expect((await api(h, '/api/login-links', { body: {}, cookie })).status).toBe(200)
    }
    const refused = await api<{ error: { message: string } }>(h, '/api/login-links', { body: {}, cookie })
    expect(refused.status).toBe(409)
    expect(refused.body.error.message).toMatch(/officemates hub sign-out-all/)
    expect((await api(h, '/api/login-links', { body: {} })).status).toBe(401)
    expect(
      (await api(h, '/api/login-links', { body: {}, cookie, origin: 'http://evil.example' })).status,
    ).toBe(403)
  })

  it('prints a new link on start only when nobody could sign in', async () => {
    const dataDir = tempDir()
    let h = await startTestHub({ dataDir })
    const first = h.handle.loginLink
    expect(first).toBeDefined()
    await login(h, first?.token)
    await h.close()
    // A live session: no new link.
    h = await startTestHub({ dataDir })
    expect(h.handle.loginLink).toBeUndefined()
    await h.close()
    // Nobody signed in and every link used or expired: a fresh one.
    const db = HubDb.open(dataDir, { create: false })
    db.deleteAllSessions()
    db.close()
    hub = await startTestHub({ dataDir })
    expect(hub.handle.loginLink?.token).toBeDefined()
    expect(hub.handle.loginLink?.token).not.toBe(first?.token)
    expect(hub.handle.loginLink?.expiresAt).toBeLessThanOrEqual(Date.now() + LOGIN_LINK_TTL_MS)
  })

  it('ends a session after 7 idle days, and 30 days after sign-in however busy', async () => {
    const h = await setup()
    const realNow = h.core.now
    const t0 = Date.now()
    h.core.now = () => t0
    const idle = await login(h)
    const busy = await login(h)
    const signedIn = async (cookie: string, at: number) => {
      h.core.now = () => at
      return (await api<{ authenticated: boolean }>(h, '/api/session', { cookie })).body.authenticated
    }
    try {
      expect(SESSION_IDLE_MS).toBe(7 * DAY)
      expect(await signedIn(idle, t0 + 6 * DAY)).toBe(true)
      expect(await signedIn(idle, t0 + 12 * DAY)).toBe(true)
      // Then seven days without use.
      expect(await signedIn(idle, t0 + 19 * DAY + 60_000)).toBe(false)
      for (const day of [5, 10, 15, 20, 25, 29]) expect(await signedIn(busy, t0 + day * DAY)).toBe(true)
      expect(await signedIn(busy, t0 + SESSION_MAX_MS + 60_000)).toBe(false)
    } finally {
      h.core.now = realNow
    }
  })

  it('keeps the session of an open office tab alive', async () => {
    const h = await setup()
    const cookie = await login(h)
    const ui = await UiClient.connect(h, cookie)
    uis.push(ui)
    await ui.wait('snapshot')
    const realNow = h.core.now
    try {
      for (const day of [5, 10, 15]) {
        h.core.now = () => Date.now() + day * DAY
        h.core.auth.prune(h.core.now())
      }
      expect((await api<{ authenticated: boolean }>(h, '/api/session', { cookie })).body.authenticated).toBe(
        true,
      )
    } finally {
      h.core.now = realNow
    }
  })
})

describe('signed-in browsers', () => {
  it('lists browsers with times, address and browser, and marks the current one', async () => {
    const h = await setup()
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    const res = await api(h, '/api/login', { body: { token: h.loginToken() }, headers: { 'user-agent': ua } })
    const cookie = (res.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
    await login(h)
    const list = await api<{
      sessions: {
        id: string
        createdAt: number
        lastSeenAt: number
        address: string
        browser: string
        current: boolean
      }[]
    }>(h, '/api/sessions', { cookie })
    expect(list.status).toBe(200)
    expect(list.body.sessions).toHaveLength(2)
    const mine = list.body.sessions.find((s) => s.current)
    expect(mine).toMatchObject({ browser: 'Chrome 131 on macOS', address: '127.0.0.1' })
    expect(mine?.id).toMatch(/^s_[0-9a-z]{12}$/)
    expect(list.body.sessions.filter((s) => s.current)).toHaveLength(1)
    expect((await api(h, '/api/sessions')).status).toBe(401)
  })

  it('signs one browser out and closes its office tab; then all others', async () => {
    const h = await setup()
    const mine = await login(h)
    const theirs = await login(h)
    const third = await login(h)
    const tab = await UiClient.connect(h, theirs)
    uis.push(tab)
    await tab.wait('snapshot')
    const list = await api<{ sessions: { id: string; current: boolean }[] }>(h, '/api/sessions', {
      cookie: theirs,
    })
    const target = list.body.sessions.find((s) => s.current)?.id ?? ''
    const out = await api(h, `/api/sessions/${target}/sign-out`, { body: {}, cookie: mine })
    expect(out.status).toBe(200)
    expect(await tab.waitClosed()).toBe(4401)
    expect((await api(h, '/api/session', { cookie: theirs })).body).toMatchObject({ authenticated: false })
    expect((await api(h, `/api/sessions/${target}/sign-out`, { body: {}, cookie: mine })).status).toBe(404)
    expect((await api(h, '/api/sessions/garbage/sign-out', { body: {}, cookie: mine })).status).toBe(404)

    const others = await api<{ signedOut: number }>(h, '/api/sessions/sign-out-others', {
      body: {},
      cookie: mine,
    })
    expect(others.body.signedOut).toBe(1)
    expect((await api(h, '/api/session', { cookie: third })).body).toMatchObject({ authenticated: false })
    expect((await api(h, '/api/session', { cookie: mine })).body).toMatchObject({ authenticated: true })
    const actions = h.core.db.listAudit(50).map((r) => r.action)
    expect(actions).toEqual(expect.arrayContaining(['session.sign_out', 'session.sign_out_others']))
  })

  it('labels common browsers briefly', () => {
    expect(browserLabel('Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0')).toBe(
      'Firefox 132 on Linux',
    )
    expect(
      browserLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari 17 on iOS')
    expect(browserLabel('curl/8.4.0')).toBe('curl/8.4.0')
    expect(browserLabel(null)).toBeNull()
  })
})

describe('sign-out-all (D7, D9)', () => {
  it('ends sessions, cancels links, revokes unused invites and lists machines joined since last time', async () => {
    const h = await setup()
    const cookie = await login(h)
    const spare = h.loginToken()
    const early = await TestDevice.paired(h, 'early-box')
    devices.push(early)
    const leftover = h.handle.createInvite({ autoApprove: true })

    const first = signOutAllInDataDir(h.dataDir)
    expect(first).toMatchObject({ sessions: 1, invites: 1 })
    expect(first.links).toBeGreaterThanOrEqual(2)
    expect(first.since).toBeUndefined()
    expect(first.joined.map((d) => d.name)).toEqual(['early-box'])
    expect((await api(h, '/api/session', { cookie })).body).toMatchObject({ authenticated: false })
    const cancelled = await api<{ error: { message: string } }>(h, '/api/login', { body: { token: spare } })
    expect(cancelled.status).toBe(410)
    expect(cancelled.body.error.message).toMatch(/cancelled/)
    const paired = await api(h, '/api/pair', { body: pairBody(leftover.display) })
    expect(paired.status).toBe(401)

    const late = await TestDevice.paired(h, 'late-box')
    devices.push(late)
    const second = signOutAllInDataDir(h.dataDir)
    expect(second.since).toBeGreaterThan(0)
    expect(second.joined.map((d) => d.name)).toEqual(['late-box'])
    await login(h, second.link.token)
    const row = h.core.db.listAudit(50).find((r) => r.action === 'operator.sign_out_all')
    expect(row?.actor).toBe('cli')
    expect(row?.detail.joinedSince).toEqual([{ id: late.deviceId, name: 'late-box', status: 'approved' }])
  })
})

describe('sign-out-all with connected apps', () => {
  it('names the apps, whose tokens still work, and lists no computer for them', async () => {
    const h = await setup()
    expect(signOutAllInDataDir(h.dataDir).apps).toEqual([])
    createLinkInDataDir(h.dataDir, { name: 'codex', peerTalk: false })
    expect(signOutAllInDataDir(h.dataDir)).toMatchObject({ joined: [], apps: ['codex'] })
  })
})

describe('invites need approval', () => {
  it('makes office invites wait for approval unless asked, at most a day long', async () => {
    const h = await setup()
    const cookie = await login(h)
    const manual = await api<{ code: string; autoApprove: boolean }>(h, '/api/invites', { body: {}, cookie })
    expect(manual.body.autoApprove).toBe(false)
    expect((await api(h, '/api/pair', { body: pairBody(manual.body.code, 'needs-ok') })).body).toMatchObject({
      status: 'pending',
    })
    const auto = await api<{ code: string }>(h, '/api/invites', { body: { autoApprove: true }, cookie })
    expect((await api(h, '/api/pair', { body: pairBody(auto.body.code, 'let-in') })).body).toMatchObject({
      status: 'approved',
    })
    expect((await api(h, '/api/invites', { body: { ttlMinutes: 24 * 60 + 1 }, cookie })).status).toBe(400)
    expect((await api(h, '/api/invites', { body: { ttlMinutes: 24 * 60 }, cookie })).status).toBe(200)
    expect(h.handle.createInvite().autoApprove).toBe(false)
  })

  it('lists unused invites without their codes and revokes one', async () => {
    const h = await setup()
    const cookie = await login(h)
    const made = await api<{ id: string; code: string }>(h, '/api/invites', {
      body: { ttlMinutes: 30 },
      cookie,
    })
    const used = h.handle.createInvite()
    expect((await api(h, '/api/pair', { body: pairBody(used.display, 'used-it') })).status).toBe(200)
    const list = await api<{ invites: Record<string, unknown>[] }>(h, '/api/invites', { cookie })
    expect(list.body.invites).toEqual([
      {
        id: made.body.id,
        createdAt: expect.any(Number),
        expiresAt: expect.any(Number),
        autoApprove: false,
        createdBy: 'operator',
      },
    ])
    expect(JSON.stringify(list.body)).not.toContain(made.body.code)
    expect((await api(h, '/api/invites')).status).toBe(401)
    expect(
      (await api(h, `/api/invites/${made.body.id}/revoke`, { body: {}, cookie, origin: null })).status,
    ).toBe(403)
    expect((await api(h, `/api/invites/${made.body.id}/revoke`, { body: {}, cookie })).status).toBe(200)
    expect((await api(h, `/api/invites/${made.body.id}/revoke`, { body: {}, cookie })).status).toBe(404)
    expect((await api(h, `/api/invites/${used.id}/revoke`, { body: {}, cookie })).status).toBe(404)
    expect((await api(h, '/api/pair', { body: pairBody(made.body.code, 'too-late') })).status).toBe(401)
    expect((await api<{ invites: unknown[] }>(h, '/api/invites', { cookie })).body.invites).toEqual([])
    const row = h.core.db.listAudit(50).find((r) => r.action === 'invite.revoke')
    expect(row).toMatchObject({ actor: 'operator', target: made.body.id, detail: { ip: '127.0.0.1' } })
    expect(row?.detail.session).toMatch(/^s_/)
  })
})

describe('plain http exposure', () => {
  it('refuses to start where plain http would cross a network others can read', async () => {
    for (const opts of [
      { host: '0.0.0.0' },
      { host: '192.168.1.5' },
      { host: '0.0.0.0', publicUrl: 'http://office.example.com' },
      { host: '127.0.0.1', publicUrl: 'http://203.0.113.10:7801' },
    ]) {
      const dataDir = tempDir()
      dirs.push(dataDir)
      const err = await startHub({ ...opts, port: 0, dataDir, logger: silentLogger }).catch((e: unknown) => e)
      expect(isOfficematesError(err), JSON.stringify(opts)).toBe(true)
      expect((err as Error).message).toMatch(/--insecure/)
      expect((err as Error).message).toMatch(/https --public-url/)
    }
    expect(hubExposure('0.0.0.0', 'https://office.example.com')).toEqual({ ok: true })
    expect(hubExposure('0.0.0.0', 'http://hub.tail1234.ts.net:7777')).toEqual({ ok: true })
    expect(hubExposure('100.101.102.103')).toEqual({ ok: true })
    expect(hubExposure('fd7a:115c:a1e0::5')).toEqual({ ok: true })
    expect(hubExposure('127.0.0.1', 'http://localhost:8080')).toEqual({ ok: true })
    expect(hubExposure('::1')).toEqual({ ok: true })
    expect(hubExposure('0.0.0.0', 'http://localhost:7777').ok).toBe(false)
    expect(hubExposure('100.200.1.1').ok).toBe(false)
  })

  it('accepts a sign-in over plain http only from this machine or Tailscale, and cancels the exposed link', async () => {
    // Behind a proxy: only then does the hub believe X-Forwarded-For.
    const h = await setup({ publicUrl: 'http://hub.tail1234.ts.net:7777' })
    const token = h.loginToken()
    const lan = await api<{ error: { message: string } }>(h, '/api/login', {
      body: { token },
      headers: { 'x-forwarded-for': '198.51.100.7' },
    })
    expect(lan.status).toBe(403)
    expect(lan.body.error.message).toMatch(/officemates hub login-link/)
    // The token crossed the network in the clear: it no longer works anywhere.
    const after = await api<{ error: { message: string } }>(h, '/api/login', { body: { token } })
    expect(after.status).toBe(410)
    expect(after.body.error.message).toMatch(/cancelled/)
    const fromTailnet = await api(h, '/api/login', {
      body: { token: h.loginToken() },
      headers: { 'x-forwarded-for': '100.101.102.103' },
    })
    expect(fromTailnet.status).toBe(200)
    const overTls = await api(h, '/api/login', {
      body: { token: h.loginToken() },
      headers: { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https' },
      origin: h.url.replace('http:', 'https:'),
    })
    expect(overTls.status).toBe(200)
    expect(overTls.headers.getSetCookie()[0]).toContain('Secure')
    const audit = h.core.db.listAudit(50).findLast((r) => r.action === 'login.fail')
    expect(audit?.detail).toMatchObject({ reason: 'plain-http', cancelled: true, ip: '198.51.100.7' })
  })

  it('takes plain-http sign-ins from anywhere when started with --insecure, and never adds --insecure to join commands', async () => {
    const h = await setup({ publicUrl: 'http://203.0.113.10:7801', insecure: true })
    const res = await api(h, '/api/login', {
      body: { token: h.loginToken() },
      headers: { 'x-forwarded-for': '198.51.100.7' },
    })
    expect(res.status).toBe(200)
    const cookie = (res.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
    const invite = await api<{ joinCommand: string }>(h, '/api/invites', { body: {}, cookie })
    expect(invite.body.joinCommand).toMatch(/^officemates join http:\/\/203\.0\.113\.10:7801 [0-9A-Z-]{12}$/)
    expect(joinCommandFor('http://192.168.1.5:7777', 'ABCD-EFGH-JK')).not.toContain('--insecure')
  })

  it('sends HSTS and a Secure cookie for an https public URL even without X-Forwarded-Proto', async () => {
    const h = await setup({ publicUrl: 'https://office.example.com' })
    const u = new URL(h.url)
    const body = JSON.stringify({ token: h.loginToken() })
    // fetch cannot set Host: a proxy that forwards the public name but forgets X-Forwarded-Proto.
    const res = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            hostname: u.hostname,
            port: u.port,
            path: '/api/login',
            method: 'POST',
            headers: {
              host: 'office.example.com',
              origin: 'https://office.example.com',
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              [PAGE_KEY_HEADER]: NO_PAGE_KEY,
            },
          },
          (r) => {
            r.resume()
            r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers }))
          },
        )
        req.on('error', reject)
        req.end(body)
      },
    )
    expect(res.status).toBe(200)
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000')
    expect(String(res.headers['set-cookie'])).toContain('Secure')
    // The same hub reached as localhost keeps a cookie that works there.
    const local = await api(h, '/api/login', { body: { token: h.loginToken() } })
    expect(local.headers.getSetCookie()[0]).not.toContain('Secure')
  })
})

describe('operator audit rows', () => {
  it('records operator messages and names the session and address on every operator row', async () => {
    const h = await setup()
    const b = await TestDevice.online(h, 'frankfurt-api')
    devices.push(b)
    const be = await b.addAgent('backend')
    const cookie = await login(h)
    const ui = await UiClient.connect(h, cookie)
    uis.push(ui)
    await ui.wait('snapshot')
    ui.send({
      t: 'operator.say',
      to: { kind: 'agent', agentId: be.agentId },
      text: 'Please run the migration',
    })
    const d = await b.waitDeliver()
    ui.send({ t: 'policy.set', patch: { defaultLevel: 'observe' } })
    await ui.wait('policy', (f) => f.policy.defaultLevel === 'observe')
    await api(h, `/api/machines/${b.deviceId}/rename`, { body: { name: 'fra-api' }, cookie })
    const sessions = await api<{ sessions: { id: string }[] }>(h, '/api/sessions', { cookie })
    const sid = sessions.body.sessions[0]?.id

    const rows = h.core.db.listAudit(100)
    const said = rows.find((r) => r.action === 'operator.say')
    expect(said).toMatchObject({
      actor: 'operator',
      target: be.agentId,
      detail: {
        to: 'agent',
        messageId: d.envelope.id,
        textSha256: sha256Hex('Please run the migration'),
        session: sid,
        ip: '127.0.0.1',
      },
    })
    for (const action of ['policy.change', 'device.rename', 'login.ok']) {
      const row = rows.find((r) => r.action === action)
      expect(row?.detail, action).toMatchObject({ session: sid, ip: '127.0.0.1' })
    }
  })
})

describe('migration from the reusable admin token', () => {
  it('drops the old token, its sessions and gives invites an id', async () => {
    const dir = tempDir()
    dirs.push(dir)
    HubDb.open(dir, { create: true }).close()
    const raw = new (databaseClass())(dbPath(dir))
    raw.exec('DROP INDEX operator_sessions_sid')
    raw.exec('DROP INDEX invites_id')
    for (const col of ['sid', 'address', 'user_agent'])
      raw.exec(`ALTER TABLE operator_sessions DROP COLUMN ${col}`)
    raw.exec('ALTER TABLE invites DROP COLUMN id')
    raw.exec('DROP TABLE login_links')
    raw.exec(`INSERT INTO meta (key, value) VALUES ('admin_token_hash', '${sha256Hex('old-token')}')`)
    raw.exec(
      `INSERT INTO operator_sessions (id_hash, created_at, expires_at, last_seen_at) VALUES ('h', 0, ${Date.now() + DAY}, 0)`,
    )
    raw.exec(
      `INSERT INTO invites (code_hash, created_at, expires_at, used_at, used_by, auto_approve, created_by)
       VALUES ('c', 0, ${Date.now() + DAY}, NULL, NULL, 1, 'cli')`,
    )
    raw.close()
    const db = HubDb.open(dir, { create: false })
    try {
      expect(db.getMeta('admin_token_hash')).toBeUndefined()
      expect(db.countLiveSessions(Date.now())).toBe(0)
      expect(db.listOpenInvites(Date.now())[0]?.id).toMatch(/^[0-9a-f]{16}$/)
    } finally {
      db.close()
    }
    hub = await startTestHub({ dataDir: dir })
    expect(hub.handle.loginLink).toBeDefined()
    expect((await api(hub, '/api/login', { body: { token: 'old-token-old-token-old-token' } })).status).toBe(
      401,
    )
  })
})

describe('pairing still works with the new invite ids', () => {
  it('pairs through the client with an auto-approve invite', async () => {
    const h = await setup()
    const invite = h.handle.createInvite({ autoApprove: true })
    const res = await pairDevice({ hubUrl: h.url, ...pairBody(invite.display, 'client-box') })
    expect(res.status).toBe('approved')
  })
})
