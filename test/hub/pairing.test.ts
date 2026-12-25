import { afterEach, describe, expect, it } from 'vitest'
import { createInviteInDataDir } from '../../src/hub'
import { generateKeyPair, handshakePayload, loadPrivateKey, signBytes } from '../../src/shared/crypto'
import { UNPROVEN_OFFICE } from '../../src/shared/device-link'
import { OfficematesError } from '../../src/shared/errors'
import { pairDevice, pairStatus } from '../../src/shared/pair-client'
import type { MachineInfo } from '../../src/shared/protocol'
import {
  api,
  closeCode,
  FrameLog,
  login,
  nextMessage,
  rawDeviceSocket,
  startTestHub,
  TestDevice,
  type TestHub,
  waitFor,
} from './helpers'

let hub: TestHub
const devices: TestDevice[] = []

async function setup() {
  hub = await startTestHub()
  return hub
}

async function device(name: string, autoApprove = true): Promise<TestDevice> {
  const d = await TestDevice.paired(hub, name, autoApprove)
  devices.push(d)
  return d
}

afterEach(async () => {
  for (const d of devices.splice(0)) {
    expect(d.invalidFrames).toEqual([])
    await d.disconnect()
  }
  await hub?.stop()
})

const pairBody = (code: string, name = 'laptop') => ({
  code,
  publicKey: generateKeyPair().publicKey,
  name,
  hostname: 'laptop.local',
  platform: 'linux',
  version: '0.0.0-test',
})

async function auditActions(): Promise<string[]> {
  return hub.core.db.listAudit(500).map((r) => r.action)
}

describe('pairing', () => {
  it('auto-approves with an operator invite and welcomes the device', async () => {
    await setup()
    const dev = new TestDevice(hub, 'MacBook Pro')
    devices.push(dev)
    const res = await dev.pair(true)
    expect(res).toEqual({
      deviceId: dev.deviceId,
      status: 'approved',
      hub: {
        id: hub.handle.hubId,
        name: 'officemates',
        publicKey: hub.handle.hubPublicKey,
        version: expect.any(String),
      },
      name: 'macbook-pro',
    })
    await dev.connect()
    const welcome = dev.welcome
    expect(welcome?.deviceId).toBe(dev.deviceId)
    const me = welcome?.peers.find((p) => p.deviceId === dev.deviceId)
    expect(me).toMatchObject({
      name: 'macbook-pro',
      status: 'approved',
      online: true,
      publicKey: dev.publicKey,
    })
    expect(welcome?.policy.paused).toBe(false)
    expect(await auditActions()).toEqual(expect.arrayContaining(['invite.create', 'pair.ok', 'hub.start']))
  })

  it('keeps a pending device waiting, then lets it in the moment the operator approves', async () => {
    await setup()
    const dev = await device('build-box', false)
    expect(await pairStatus(hub.url, dev.deviceId, dev.key)).toBe('pending')
    await dev.connect({ until: 'pending' })
    expect(dev.connected).toBe(false)
    expect(dev.pendingSeen).toBe(1)

    const cookie = await login(hub)
    const machines = await api<{ machines: MachineInfo[] }>(hub, '/api/machines', { cookie })
    expect(machines.body.machines.find((m) => m.deviceId === dev.deviceId)?.status).toBe('pending')

    const approved = await api<{ machine: MachineInfo }>(hub, `/api/machines/${dev.deviceId}/approve`, {
      method: 'POST',
      cookie,
    })
    expect(approved.status).toBe(200)
    expect(approved.body.machine.status).toBe('approved')
    await waitFor(() => dev.welcome, 3000, 'welcome after approval')
    expect(dev.connected).toBe(true)
    expect(await pairStatus(hub.url, dev.deviceId, dev.key)).toBe('approved')
    expect(await auditActions()).toContain('device.approve')
  })

  it('closes a pending socket after the hold with a reconnectable code', async () => {
    await setup()
    hub.core.pendingHoldMs = 150
    const dev = await device('waiting-room', false)
    await dev.connect({ until: 'pending', reconnect: true })
    // The link reconnects on its own (4425 is not fatal) and is told again that it is pending.
    await waitFor(() => dev.pendingSeen >= 2 || undefined, 5000, 'second pending')
    expect(dev.fatal).toBeUndefined()
    hub.core.pendingHoldMs = 60_000
    await waitFor(() => (hub.core.pendingConns.has(dev.deviceId) ? true : undefined), 5000, 'held again')
    hub.handle.approveDevice(dev.deviceId)
    await waitFor(() => dev.welcome, 3000, 'welcome')
    expect(dev.connected).toBe(true)
  })

  it('rejects unknown, malformed, used and expired codes and reused keys', async () => {
    await setup()
    const bad = await api(hub, '/api/pair', { body: pairBody('ZZZZ-ZZZZ-ZZ') })
    expect(bad.status).toBe(401)
    expect(bad.body).toMatchObject({ error: { code: 'unauthorized' } })
    expect((await api(hub, '/api/pair', { body: pairBody('hello') })).status).toBe(401)

    const invite = hub.handle.createInvite()
    expect((await api(hub, '/api/pair', { body: pairBody(invite.display) })).status).toBe(200)
    const used = await api(hub, '/api/pair', { body: pairBody(invite.display) })
    expect(used.status).toBe(410)
    expect(used.body).toMatchObject({ error: { code: 'expired', message: expect.stringContaining('used') } })

    const short = hub.handle.createInvite({ ttlMs: 60_000 })
    const realNow = hub.core.now
    hub.core.now = () => Date.now() + 61_000
    try {
      const expired = await api(hub, '/api/pair', { body: pairBody(short.display) })
      expect(expired.status).toBe(410)
      expect(expired.body).toMatchObject({ error: { message: expect.stringContaining('expired') } })
    } finally {
      hub.core.now = realNow
    }

    const dev = await device('dup')
    const again = await dev.pair(true).catch((e: unknown) => e)
    expect(again).toBeInstanceOf(OfficematesError)
    expect((again as OfficematesError).code).toBe('conflict')
    expect(await auditActions()).toContain('pair.fail')
  })

  it('rate limits failed attempts per address, even for a valid code', async () => {
    await setup()
    for (let i = 0; i < 10; i++) {
      expect((await api(hub, '/api/pair', { body: pairBody('ZZZZ-ZZZZ-ZZ') })).status).toBe(401)
    }
    const limited = await api(hub, '/api/pair', { body: pairBody('ZZZZ-ZZZZ-ZZ') })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(limited.body).toMatchObject({ error: { code: 'rate_limited', retryAfterMs: expect.any(Number) } })
    const invite = hub.handle.createInvite()
    expect((await api(hub, '/api/pair', { body: pairBody(invite.display) })).status).toBe(429)
  })

  it('issues invites over REST with a join command', async () => {
    await setup()
    const cookie = await login(hub)
    const res = await api<{ code: string; expiresAt: number; joinCommand: string }>(hub, '/api/invites', {
      body: { autoApprove: false, ttlMinutes: 30 },
      cookie,
    })
    expect(res.status).toBe(200)
    expect(res.body.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2}$/)
    expect(res.body.joinCommand).toBe(`officemates join ${hub.url} ${res.body.code}`)
    expect(res.body.expiresAt - Date.now()).toBeGreaterThan(29 * 60_000)
    const paired = await api(hub, '/api/pair', { body: pairBody(res.body.code) })
    expect(paired.body).toMatchObject({ status: 'pending' })
  })

  it('accepts invites created by the CLI while the hub runs', async () => {
    await setup()
    const invite = createInviteInDataDir(hub.dataDir, { autoApprove: true })
    const res = await pairDevice({ hubUrl: hub.url, ...pairBody(invite.display) })
    expect(res.status).toBe('approved')
    const row = hub.core.db.listAudit(50).find((r) => r.action === 'invite.create' && r.actor === 'cli')
    expect(row).toBeDefined()
    expect(hub.core.db.verifyAuditChain().ok).toBe(true)
  })

  it('answers signed status polls only for the right key', async () => {
    await setup()
    const dev = await device('poller', false)
    const ts = Date.now()
    const forged = signBytes(
      loadPrivateKey(generateKeyPair().privateKeyPem),
      handshakePayload.pairStatus(dev.deviceId, ts),
    )
    const res = await api(hub, `/api/pair/${dev.deviceId}?ts=${ts}&sig=${forged}`)
    expect(res.status).toBe(401)
    const unknown = await pairStatus(hub.url, 'd_0000000000000000', dev.key).catch((e: unknown) => e)
    expect((unknown as OfficematesError).code).toBe('not_found')
  })
})

describe('device authentication', () => {
  it('rejects a handshake signed with the wrong key (4401)', async () => {
    await setup()
    const dev = await device('victim')
    const { ws, challenge } = await rawDeviceSocket(hub)
    expect(challenge.t).toBe('challenge')
    const ts = Date.now()
    const wrong = loadPrivateKey(generateKeyPair().privateKeyPem)
    ws.send(
      JSON.stringify({
        t: 'auth',
        deviceId: dev.deviceId,
        ts,
        sig: signBytes(wrong, handshakePayload.auth(hub.handle.hubId, String(challenge.nonce), ts)),
        version: 'x',
        hostname: 'h',
        platform: 'p',
      }),
    )
    expect(await nextMessage(ws)).toMatchObject({ t: 'error', code: 'unauthorized' })
    expect(await closeCode(ws)).toBe(4401)
    expect(await auditActions()).toContain('device.auth_fail')
  })

  it('rejects unknown devices, stale timestamps and non-auth first frames', async () => {
    await setup()
    const dev = await device('clocky')
    const kp = generateKeyPair()
    const unknownKey = loadPrivateKey(kp.privateKeyPem)
    {
      const { ws, challenge } = await rawDeviceSocket(hub)
      const ts = Date.now()
      ws.send(
        JSON.stringify({
          t: 'auth',
          deviceId: 'd_0000000000000000',
          ts,
          sig: signBytes(unknownKey, handshakePayload.auth(hub.handle.hubId, String(challenge.nonce), ts)),
          version: 'x',
          hostname: 'h',
          platform: 'p',
        }),
      )
      expect(await nextMessage(ws)).toMatchObject({ t: 'error', code: 'unauthorized' })
      expect(await closeCode(ws)).toBe(4401)
    }
    {
      const { ws, challenge } = await rawDeviceSocket(hub)
      const ts = Date.now() - 11 * 60_000
      ws.send(
        JSON.stringify({
          t: 'auth',
          deviceId: dev.deviceId,
          ts,
          sig: signBytes(dev.key, handshakePayload.auth(hub.handle.hubId, String(challenge.nonce), ts)),
          version: 'x',
          hostname: 'h',
          platform: 'p',
        }),
      )
      expect(await nextMessage(ws)).toMatchObject({ t: 'error', code: 'unauthorized', message: /clock/ })
      expect(await closeCode(ws)).toBe(4401)
    }
    {
      const { ws } = await rawDeviceSocket(hub)
      ws.send(JSON.stringify({ t: 'ping' }))
      expect(await nextMessage(ws)).toMatchObject({ t: 'error', code: 'bad_request' })
      expect(await closeCode(ws)).toBe(4400)
    }
    {
      const { ws } = await rawDeviceSocket(hub)
      ws.send('{not json')
      expect(await nextMessage(ws)).toMatchObject({ t: 'error', code: 'bad_request' })
      expect(await closeCode(ws)).toBe(4400)
    }
  })

  it('signs challenges with the hub key, so a different pinned key aborts', async () => {
    await setup()
    const dev = await device('pinned')
    await dev.connect({ hubPublicKey: generateKeyPair().publicKey, until: 'fatal' })
    expect(dev.fatal?.message).toBe(UNPROVEN_OFFICE)
    expect(dev.connected).toBe(false)
  })

  it('revokes a connected device: socket closed, agents offline, future auth refused', async () => {
    await setup()
    const victim = await device('stolen-laptop')
    const witness = await device('observer')
    await victim.connect()
    await witness.connect()
    const agent = await victim.addAgent('worker')
    await witness.frames.wait(
      (f) => f.t === 'agent.update' && f.agent.agentId === agent.agentId && f.agent.online,
    )

    const cookie = await login(hub)
    const res = await api<{ machine: MachineInfo }>(hub, `/api/machines/${victim.deviceId}/revoke`, {
      method: 'POST',
      cookie,
    })
    expect(res.body.machine.status).toBe('revoked')
    await waitFor(() => victim.fatal, 3000, 'fatal on revoked device')
    await witness.frames.wait(
      (f) => f.t === 'agent.update' && f.agent.agentId === agent.agentId && !f.agent.online,
    )
    await witness.frames.wait(
      (f) => f.t === 'peers' && f.peers.some((p) => p.deviceId === victim.deviceId && p.status === 'revoked'),
    )
    expect(hub.core.devices.has(victim.deviceId)).toBe(false)

    await victim.connect({ until: 'fatal' })
    expect(victim.fatal).toBeDefined()
    expect(await auditActions()).toContain('device.revoke')
    // A revoked machine's agents are no longer addressable.
    const be = await witness.addAgent('backend')
    const err = await witness
      .say(be.agentId, { kind: 'agent', agentId: agent.agentId }, 'hi')
      .catch((e: unknown) => e)
    expect((err as OfficematesError).code).toBe('not_found')
  })

  it('replaces an older connection of the same device', async () => {
    await setup()
    const dev = await device('flaky')
    await dev.connect()
    const first = dev.link
    const second = new TestDevice(hub, 'flaky')
    Object.assign(second, { key: dev.key, publicKey: dev.publicKey, deviceId: dev.deviceId })
    devices.push(second)
    await second.connect()
    await waitFor(() => !first?.connected, 3000, 'old link dropped')
    expect(second.connected).toBe(true)
    expect(hub.core.devices.size).toBe(1)
  })

  it('drops devices that go silent for a minute', async () => {
    await setup()
    const dev = await device('sleepy')
    await dev.connect()
    let disconnected = false
    dev.link?.on('disconnected', () => {
      disconnected = true
    })
    hub.core.checkHeartbeats(Date.now() + 61_000)
    await waitFor(() => disconnected, 3000, 'heartbeat disconnect')
    expect(hub.core.devices.size).toBe(0)
  })

  it('answers pings with pongs and malformed frames with correlated errors', async () => {
    await setup()
    const { ws, challenge } = await rawDeviceSocket(hub)
    const log = new FrameLog<Record<string, unknown>>()
    ws.on('message', (data) => log.push(JSON.parse(data.toString())))
    const dev = await device('pinger')
    const ts = Date.now()
    ws.send(
      JSON.stringify({
        t: 'auth',
        deviceId: dev.deviceId,
        ts,
        sig: signBytes(dev.key, handshakePayload.auth(hub.handle.hubId, String(challenge.nonce), ts)),
        version: 'x',
        hostname: 'h',
        platform: 'p',
      }),
    )
    await log.wait((f) => f.t === 'welcome')
    ws.send(JSON.stringify({ t: 'ping' }))
    await log.wait((f) => f.t === 'pong')
    ws.send(JSON.stringify({ t: 'agent.remove', reqId: 'q1', agentId: 'bad' }))
    expect(await log.wait((f) => f.reqId === 'q1')).toMatchObject({ t: 'error', code: 'bad_request' })
    ws.send(JSON.stringify({ t: 'agent.remove', reqId: 'q2', agentId: 'a_0000000000000000' }))
    expect(await log.wait((f) => f.reqId === 'q2')).toMatchObject({ t: 'error', code: 'not_found' })
    ws.send(Buffer.from([1, 2, 3]))
    await log.wait((f) => f.t === 'error' && String(f.message).includes('binary'))
    ws.close()
  })
})
