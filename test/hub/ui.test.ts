import { afterEach, describe, expect, it } from 'vitest'
import { signOutAllInDataDir } from '../../src/hub'
import { dbPath } from '../../src/hub/db'
import { CSP } from '../../src/hub/http'
import { loadSqlite } from '../../src/hub/sqlite'
import { sha256Hex, verifyObject } from '../../src/shared/crypto'
import { NO_PAGE_KEY, PAGE_KEY_HEADER, TEAM_ROOM_ID } from '../../src/shared/protocol'
import { api, login, startTestHub, TestDevice, type TestHub, tempDir, UiClient } from './helpers'

let hub: TestHub | undefined
const devices: TestDevice[] = []
const uis: UiClient[] = []

afterEach(async () => {
  for (const u of uis.splice(0)) {
    expect(u.invalid).toEqual([])
    u.close()
  }
  for (const d of devices.splice(0)) {
    expect(d.invalidFrames).toEqual([])
    await d.disconnect()
  }
  await hub?.stop()
  hub = undefined
})

async function setup(opts: Parameters<typeof startTestHub>[0] = {}): Promise<TestHub> {
  hub = await startTestHub(opts)
  return hub
}

async function connectUi(h: TestHub, cookie?: string): Promise<UiClient> {
  const client = await UiClient.connect(h, cookie ?? (await login(h)))
  uis.push(client)
  return client
}

describe('operator login', () => {
  it('reports the session and sets a strict HttpOnly cookie', async () => {
    const h = await setup()
    const anon = await api(h, '/api/session')
    // Before sign-in the hub names itself but keeps its exact version for operators.
    expect(anon.body).toEqual({
      authenticated: false,
      hub: { id: h.handle.hubId, name: 'officemates' },
      demo: false,
    })
    const res = await fetch(new URL('/api/login', h.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: h.url, [PAGE_KEY_HEADER]: NO_PAGE_KEY },
      body: JSON.stringify({ token: h.loginToken() }),
    })
    expect(res.status).toBe(200)
    const cookie = res.headers.getSetCookie()[0] ?? ''
    expect(cookie).toMatch(/^om_session=[A-Za-z0-9_-]{43}; /)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).toContain('Path=/')
    expect(cookie).toContain(`Max-Age=${30 * 24 * 3600}`)
    expect(cookie).not.toContain('Secure')
    const session = cookie.split(';')[0] ?? ''
    expect((await api(h, '/api/session', { cookie: session })).body).toMatchObject({
      authenticated: true,
      hub: { version: expect.any(String) },
    })
    // The session is stored hashed only.
    const raw = session.slice('om_session='.length)
    expect(h.core.db.getSession(raw)).toBeUndefined()
    expect(h.core.db.getSession(sha256Hex(raw))).toBeDefined()
  })

  it('marks the cookie Secure behind an https proxy', async () => {
    // X-Forwarded-Proto counts only for a hub told it runs behind a proxy (--public-url).
    const h = await setup({ publicUrl: 'https://office.example.com' })
    const res = await api(h, '/api/login', {
      body: { token: h.loginToken() },
      headers: { 'x-forwarded-proto': 'https' },
      origin: h.url.replace('http:', 'https:'),
    })
    expect(res.status).toBe(200)
    expect(res.headers.getSetCookie()[0]).toContain('Secure')
  })

  it('refuses bad tokens, cross-origin logins, and rate limits failures', async () => {
    const h = await setup()
    expect(
      (await api(h, '/api/login', { body: { token: h.loginToken() }, origin: 'https://evil.example' }))
        .status,
    ).toBe(403)
    for (let i = 0; i < 10; i++) {
      expect((await api(h, '/api/login', { body: { token: 'nope' } })).status).toBe(401)
    }
    const limited = await api(h, '/api/login', { body: { token: h.loginToken() } })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).not.toBeNull()
    // Anonymous failures are audited once per address and hour, with a summary row for the rest.
    const actions = h.core.db.listAudit(100).map((r) => r.action)
    expect(actions.filter((a) => a === 'login.fail')).toHaveLength(1)
    h.core.anonAudit.flush(Date.now(), true)
    const summary = h.core.db.listAudit(100).find((r) => r.action === 'login.fail' && r.detail.repeated)
    expect(summary?.detail.repeated).toBe(9)
  })

  it('logs out and closes that operator socket', async () => {
    const h = await setup()
    const cookie = await login(h)
    const client = await connectUi(h, cookie)
    await client.wait('snapshot')
    const out = await api(h, '/api/logout', { method: 'POST', cookie })
    expect(out.status).toBe(200)
    expect(out.headers.getSetCookie()[0]).toContain('Max-Age=0')
    expect(await client.waitClosed()).toBe(4401)
    expect((await api(h, '/api/session', { cookie })).body).toMatchObject({ authenticated: false })
  })

  it('signs everyone out while running: sessions and unused links stop working', async () => {
    const h = await setup()
    const cookie = await login(h)
    const client = await connectUi(h, cookie)
    await client.wait('snapshot')
    const unused = h.loginToken()
    const out = signOutAllInDataDir(h.dataDir)
    expect(out.sessions).toBe(1)
    expect((await api(h, '/api/login', { body: { token: unused } })).status).toBe(410)
    expect((await api(h, '/api/session', { cookie })).body).toMatchObject({ authenticated: false })
    h.core.checkSessions(Date.now())
    expect(await client.waitClosed()).toBe(4401)
    await login(h, out.link.token)
    expect(
      h.core.db.listAudit(50).some((r) => r.action === 'operator.sign_out_all' && r.actor === 'cli'),
    ).toBe(true)
  })

  it('prints a sign-in link only when nobody could sign in, and keeps identity across restarts', async () => {
    const dataDir = tempDir()
    const first = await startTestHub({ dataDir })
    const link = first.handle.loginLink
    expect(link?.url).toBe(`http://localhost:${first.handle.port}/login#t=${link?.token}`)
    const dev = await TestDevice.online(first, 'persistent')
    devices.push(dev)
    const agent = await dev.addAgent('keeper')
    await dev.disconnect()
    const { hubId, hubPublicKey } = first.handle
    await first.close()

    // The first link is still unused: a restart prints no second one.
    hub = await startTestHub({ dataDir })
    expect(hub.handle.loginLink).toBeUndefined()
    expect(hub.handle.hubId).toBe(hubId)
    expect(hub.handle.hubPublicKey).toBe(hubPublicKey)
    await login(hub, link?.token)
    const again = new TestDevice(hub, 'persistent')
    Object.assign(again, { key: dev.key, publicKey: dev.publicKey, deviceId: dev.deviceId })
    devices.push(again)
    await again.connect()
    const known = again.welcome?.agents.find((a) => a.agentId === agent.agentId)
    expect(known).toMatchObject({ name: 'keeper', online: false, seat: 0 })
  })
})

describe('operator socket', () => {
  it('requires the session cookie and a same-origin Origin', async () => {
    const h = await setup()
    const cookie = await login(h)
    await expect(UiClient.connect(h, undefined)).rejects.toThrow(/401/)
    await expect(UiClient.connect(h, cookie, 'https://evil.example')).rejects.toThrow(/403/)
    await expect(UiClient.connect(h, cookie, null)).rejects.toThrow(/403/)
    await expect(UiClient.connect(h, 'om_session=forged-session-value-1234567890')).rejects.toThrow(/401/)
    const ok = await connectUi(h, cookie)
    await ok.wait('snapshot')
  })

  it('accepts the configured public origin', async () => {
    const h = await setup({ publicUrl: 'https://office.example.com' })
    const cookie = await login(h)
    const client = await UiClient.connect(h, cookie, 'https://office.example.com')
    uis.push(client)
    await client.wait('snapshot')
    const invite = await api<{ joinCommand: string }>(h, '/api/invites', {
      body: {},
      cookie,
      origin: 'https://office.example.com',
    })
    expect(invite.body.joinCommand).toMatch(/^officemates join https:\/\/office\.example\.com [0-9A-Z-]{12}$/)
  })

  it('sends a schema-valid snapshot followed by live deltas', async () => {
    const h = await setup({ demo: true, name: 'Team office' })
    const a = await TestDevice.online(h, 'macbook-pro')
    devices.push(a)
    const fe = await a.addAgent('frontend')
    const client = await connectUi(h)
    const snap = await client.wait('snapshot')
    expect(snap.demo).toBe(true)
    expect(snap.hub).toMatchObject({
      id: h.handle.hubId,
      name: 'Team office',
      publicKey: h.handle.hubPublicKey,
    })
    expect(snap.machines.map((m) => m.name)).toEqual(['macbook-pro'])
    expect(snap.agents.map((x) => x.handle)).toEqual(['frontend@macbook-pro'])
    expect(snap.stats).toMatchObject({ machinesOnline: 1, agentsOnline: 1, activeMeetings: 0 })
    expect(snap.policy.meeting).toEqual({ maxTurns: 40, maxMinutes: 30, idleMinutes: 10 })

    const b = await TestDevice.online(h, 'frankfurt-api')
    devices.push(b)
    await client.wait('machine.update', (f) => f.machine.name === 'frankfurt-api' && f.machine.online)
    const be = await b.addAgent('backend')
    await client.wait('agent.update', (f) => f.agent.agentId === be.agentId)
    b.send({ t: 'agent.status', agentId: be.agentId, status: { state: 'working', since: Date.now() } })
    await client.wait('agent.status', (f) => f.agentId === be.agentId && f.status.state === 'working')

    await a.say(fe.agentId, { kind: 'agent', agentId: be.agentId }, 'hello backend')
    const msg = await client.wait('message', (f) => f.message.text === 'hello backend')
    expect(msg.message).toMatchObject({ fromLabel: 'frontend@macbook-pro', toLabel: 'backend@frankfurt-api' })

    client.send({ t: 'policy.set', patch: { defaultLevel: 'observe' } })
    const policy = await client.wait('policy', (f) => f.policy.defaultLevel === 'observe')
    expect(policy.policy.paused).toBe(false)
    await b.frames.wait((f) => f.t === 'policy' && f.policy.defaultLevel === 'observe')
    await client.wait('agent.update', (f) => f.agent.agentId === be.agentId && f.agent.level === 'observe')

    client.send({ t: 'agent.level', agentId: fe.agentId, level: 'trusted' })
    const lvl = await client.wait('policy', (f) => f.policy.agents[fe.agentId] === 'trusted')
    expect(lvl.policy.agents).toEqual({ [fe.agentId]: 'trusted' })
    await client.wait('agent.update', (f) => f.agent.agentId === fe.agentId && f.agent.level === 'trusted')

    client.send({ t: 'control', action: 'pause' })
    await client.wait('policy', (f) => f.policy.paused)
    await a.frames.wait((f) => f.t === 'control' && f.action === 'pause')
    client.send({ t: 'control', action: 'resume' })
    await client.wait('policy', (f) => !f.policy.paused)

    h.core.pushStats(Date.now())
    const stats = await client.wait('stats')
    expect(stats.stats.messagesToday).toBe(1)

    // Bad frames come back as a toast instead of killing the socket.
    client.ws.send(JSON.stringify({ t: 'operator.say', to: { kind: 'agent', agentId: 'nope' }, text: 'x' }))
    await client.wait('toast', (f) => f.level === 'error' && f.text.startsWith('Invalid request'))
    client.send({ t: 'operator.say', to: { kind: 'agent', agentId: 'a_0000000000000000' }, text: 'x' })
    await client.wait('toast', (f) => f.level === 'error' && f.text.includes('not in the office any more'))
    client.ws.send('not json')
    await client.wait('toast', (f) => f.text === 'invalid JSON')

    const audit = h.core.db.listAudit(100).map((r) => r.action)
    expect(audit).toEqual(
      expect.arrayContaining(['policy.change', 'policy.agent_level', 'hub.pause', 'hub.resume']),
    )
  })

  it('lets the operator message an agent with a hub-signed envelope', async () => {
    const h = await setup()
    const b = await TestDevice.online(h, 'frankfurt-api')
    devices.push(b)
    const be = await b.addAgent('backend')
    const client = await connectUi(h)
    await client.wait('snapshot')
    client.send({
      t: 'operator.say',
      to: { kind: 'agent', agentId: be.agentId },
      text: 'Please run the migration',
    })
    const d = await b.waitDeliver()
    expect(d.envelope).toMatchObject({
      from: { kind: 'operator', operatorId: h.core.identity.operatorId },
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      type: 'chat',
    })
    expect(d.recipients).toEqual([be.agentId])
    expect(verifyObject(h.handle.hubPublicKey, d.envelope)).toBe(true)
    const shown = await client.wait('message', (f) => f.message.text === 'Please run the migration')
    expect(shown.message).toMatchObject({ fromLabel: 'operator', toLabel: 'backend@frankfurt-api' })
    const resnap = await connectUi(h)
    const snap = await resnap.wait('snapshot')
    expect(snap.messages.map((m) => m.text)).toContain('Please run the migration')
  })
})

describe('REST hardening', () => {
  it('requires Origin and the session for mutations, and the session for reads', async () => {
    const h = await setup()
    const cookie = await login(h)
    expect((await api(h, '/api/invites', { body: {}, cookie, origin: null })).status).toBe(403)
    expect((await api(h, '/api/invites', { body: {}, cookie, origin: 'http://evil.example' })).status).toBe(
      403,
    )
    expect((await api(h, '/api/invites', { body: {} })).status).toBe(401)
    expect((await api(h, '/api/invites', { body: {}, cookie })).status).toBe(200)
    expect((await api(h, '/api/machines')).status).toBe(401)
    expect((await api(h, '/api/audit')).status).toBe(401)
    expect((await api(h, '/api/artifacts/x.txt')).status).toBe(401)
    expect((await api(h, '/api/logout', { method: 'POST', origin: 'http://evil.example' })).status).toBe(403)
    expect((await api(h, '/api/nope', { cookie })).status).toBe(404)
    expect((await api(h, '/api/invites', { body: { ttlMinutes: 0 }, cookie })).status).toBe(400)
    expect((await api(h, '/api/invites', { body: 'not json', cookie })).status).toBe(400)
    const form = await api(h, '/api/invites', {
      body: '{}',
      cookie,
      headers: { 'content-type': 'text/plain' },
    })
    expect(form.status).toBe(400)
  })

  it('manages machines over REST', async () => {
    const h = await setup()
    const cookie = await login(h)
    const a = await TestDevice.online(h, 'old-name')
    devices.push(a)
    const agent = await a.addAgent('worker')
    const renamed = await api<{ machine: { name: string } }>(h, `/api/machines/${a.deviceId}/rename`, {
      body: { name: 'New Name!' },
      cookie,
    })
    expect(renamed.body.machine.name).toBe('new-name')
    await a.frames.wait(
      (f) =>
        f.t === 'agent.update' && f.agent.agentId === agent.agentId && f.agent.handle === 'worker@new-name',
    )
    expect(
      (await api(h, '/api/machines/d_0000000000000000/approve', { method: 'POST', cookie })).status,
    ).toBe(404)
    expect((await api(h, '/api/machines/garbage/revoke', { method: 'POST', cookie })).status).toBe(404)
    await api(h, `/api/machines/${a.deviceId}/revoke`, { method: 'POST', cookie })
    const again = await api(h, `/api/machines/${a.deviceId}/approve`, { method: 'POST', cookie })
    expect(again.status).toBe(409)
  })

  it('limits body sizes', async () => {
    const h = await setup()
    const huge = JSON.stringify({ token: 'x'.repeat(70_000) })
    const res = await api(h, '/api/login', { body: huge })
    expect(res.status).toBe(413)
    const pair = await api(h, '/api/pair', { body: { code: 'x'.repeat(70_000) } })
    expect(pair.status).toBe(413)
  })

  it('sets security headers on every response, HSTS only for https public URLs', async () => {
    const h = await setup()
    for (const path of ['/healthz', '/api/session', '/', '/missing.js', '/api/nope']) {
      const res = await fetch(new URL(path, h.url))
      expect(res.headers.get('content-security-policy')).toBe(CSP)
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(res.headers.get('x-frame-options')).toBe('DENY')
      expect(res.headers.get('permissions-policy')).toContain('camera=()')
      expect(res.headers.get('strict-transport-security')).toBeNull()
      await res.arrayBuffer()
    }
    const health = await api(h, '/healthz')
    expect(health.body).toEqual({ ok: true })
    await h.stop()
    hub = await startTestHub({ publicUrl: 'https://office.example.com' })
    const res = await fetch(new URL('/healthz', hub.url))
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000')
  })
})

describe('audit log', () => {
  it('pages through a verified hash chain and notices tampering', async () => {
    const h = await setup()
    const cookie = await login(h)
    await api(h, '/api/invites', { body: {}, cookie })
    await api(h, '/api/invites', { body: { autoApprove: false }, cookie })
    const res = await api<{
      rows: { seq: number; action: string; hash: string; prevHash: string }[]
      chainOk: boolean
    }>(h, '/api/audit?limit=2', { cookie })
    expect(res.body.chainOk).toBe(true)
    expect(res.body.rows).toHaveLength(2)
    expect(res.body.rows[0]?.action).toBe('invite.create')
    const first = res.body.rows[1]?.seq ?? 0
    const older = await api<{ rows: { seq: number; action: string }[] }>(h, `/api/audit?before=${first}`, {
      cookie,
    })
    expect(older.body.rows.every((r) => r.seq < first)).toBe(true)
    expect(older.body.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['login.ok', 'hub.start', 'login.link_create']),
    )

    const { DatabaseSync } = loadSqlite()
    const raw = new DatabaseSync(dbPath(h.dataDir))
    raw.exec(`UPDATE audit SET actor = 'someone-else' WHERE action = 'hub.start'`)
    raw.close()
    const after = await api<{ chainOk: boolean; brokenAt: number }>(h, '/api/audit', { cookie })
    expect(after.body.chainOk).toBe(false)
    expect(after.body.brokenAt).toBeGreaterThan(0)
  })
})

describe('placeholder UI', () => {
  it('serves a placeholder page when the UI is not built', async () => {
    const h = await setup()
    const res = await fetch(new URL('/', h.url))
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('web UI is not built')
    const login = await fetch(new URL('/login', h.url))
    expect(login.status).toBe(200)
    await login.text()
    expect((await fetch(new URL('/app.js', h.url))).status).toBe(404)
    const ws = await fetch(new URL('/ws/device', h.url))
    expect(ws.status).toBe(426)
  })
})
