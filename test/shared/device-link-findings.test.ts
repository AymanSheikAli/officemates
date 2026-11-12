import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type WebSocket from 'ws'
import { WebSocketServer } from 'ws'
import {
  deviceIdFor,
  generateKeyPair,
  handshakePayload,
  loadPrivateKey,
  signBytes,
  signedFramePayload,
} from '../../src/shared/crypto'
import { DeviceLink } from '../../src/shared/device-link'
import { DEFAULT_POLICY } from '../../src/shared/protocol'

// Regression tests for the review finding "DeviceLink accepts a welcome that never followed a verified
// hub challenge": a fake hub on a local WebSocket server plays the attacker.

const hub = generateKeyPair()
const hubKey = loadPrivateKey(hub.privateKeyPem)
const other = generateKeyPair()
const dev = generateKeyPair()
const deviceId = deviceIdFor(dev.publicKey)
const HUB_ID = 'h_test'

interface Fake {
  url: string
  wss: WebSocketServer
  received: unknown[]
  close: () => Promise<void>
}

const servers: Fake[] = []
const links: DeviceLink[] = []
afterEach(async () => {
  for (const l of links.splice(0)) await l.stop()
  for (const s of servers.splice(0)) await s.close()
})

async function fakeHub(script: (ws: WebSocket, received: unknown[]) => void): Promise<Fake> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((r) => wss.once('listening', () => r()))
  const received: unknown[] = []
  wss.on('connection', (ws) => {
    ws.on('message', (d) => received.push(JSON.parse(d.toString())))
    script(ws, received)
  })
  const port = (wss.address() as AddressInfo).port
  const f: Fake = {
    url: `http://127.0.0.1:${port}`,
    wss,
    received,
    close: () =>
      new Promise((r) => {
        for (const c of wss.clients) c.terminate()
        wss.close(() => r())
      }),
  }
  servers.push(f)
  return f
}

function link(url: string): { link: DeviceLink; events: string[] } {
  const l = new DeviceLink({
    hubUrl: url,
    deviceId,
    privateKey: loadPrivateKey(dev.privateKeyPem),
    hubPublicKey: hub.publicKey,
    hubId: HUB_ID,
    version: 'test',
    hostname: 'h',
    platform: 'p',
    reconnect: false,
  })
  const events: string[] = []
  l.on('connected', () => events.push('connected'))
  l.on('fatal', (e) => events.push(`fatal:${e.message}`))
  l.on('frame', (f) => events.push(`frame:${f.t}`))
  links.push(l)
  l.start()
  return { link: l, events }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function welcome(publicKey = hub.publicKey): Record<string, unknown> {
  return {
    t: 'welcome',
    deviceId,
    hub: { id: HUB_ID, name: 'hub', publicKey, version: 't' },
    peers: [],
    agents: [],
    meetings: [],
    policy: DEFAULT_POLICY,
  }
}

function signed(frame: Record<string, unknown>, nonce?: string, key = hubKey): Record<string, unknown> {
  return { ...frame, sig: signBytes(key, signedFramePayload(deviceId, frame, nonce)) }
}

/** A well-behaved hub: signed challenge, then whatever `after` sends once the device authenticated. */
function honest(after: (ws: WebSocket, nonce: string) => void) {
  return (ws: WebSocket) => {
    const nonce = 'n0nce-abc'
    const ts = Date.now()
    ws.send(
      JSON.stringify({
        t: 'challenge',
        nonce,
        hubId: HUB_ID,
        ts,
        hubSig: signBytes(hubKey, handshakePayload.challenge(HUB_ID, nonce, ts)),
      }),
    )
    ws.once('message', () => after(ws, nonce))
  }
}

describe('finding: DeviceLink trusts only a hub that passed the signed challenge', () => {
  it('a welcome without any challenge is fatal and nothing after it is accepted', async () => {
    const f = await fakeHub((ws) => {
      ws.send(JSON.stringify(welcome(other.publicKey)))
      ws.send(
        JSON.stringify({
          t: 'approval.decision',
          approvalId: 'p_01jabcdefghjkmnpqrstvwxyz0',
          decision: 'allow',
          by: 'o',
          ts: Date.now(),
        }),
      )
    })
    const { link: l, events } = link(f.url)
    await sleep(300)
    expect(events.some((e) => e.startsWith('fatal:'))).toBe(true)
    expect(events).not.toContain('connected')
    expect(events).not.toContain('frame:approval.decision')
    expect(l.connected).toBe(false)
  })

  it('a welcome naming a different hub key is fatal even after a valid challenge', async () => {
    const f = await fakeHub(
      honest((ws, nonce) => ws.send(JSON.stringify(signed(welcome(other.publicKey), nonce)))),
    )
    const { link: l, events } = link(f.url)
    await sleep(300)
    expect(events.some((e) => e.startsWith('fatal:'))).toBe(true)
    expect(l.connected).toBe(false)
  })

  it('an unsigned welcome is fatal', async () => {
    const f = await fakeHub(honest((ws) => ws.send(JSON.stringify(welcome()))))
    const { events } = link(f.url)
    await sleep(300)
    expect(events.some((e) => e.startsWith('fatal:'))).toBe(true)
    expect(events).not.toContain('connected')
  })

  it('accepts signed decisions, policy and control; drops unsigned, forged and replayed ones', async () => {
    const t0 = Date.now()
    const decision = {
      t: 'approval.decision',
      approvalId: 'p_01jabcdefghjkmnpqrstvwxyz0',
      decision: 'allow',
      by: 'o',
      ts: t0,
    }
    const f = await fakeHub(
      honest((ws, nonce) => {
        ws.send(JSON.stringify(signed(welcome(), nonce)))
        ws.send(JSON.stringify(decision))
        ws.send(JSON.stringify(signed(decision, undefined, loadPrivateKey(other.privateKeyPem))))
        ws.send(JSON.stringify(signed({ ...decision, approvalId: 'p_01jabcdefghjkmnpqrstvwxyz1' })))
        ws.send(JSON.stringify(signed({ t: 'control', action: 'pause', ts: t0 + 2 })))
        ws.send(JSON.stringify(signed({ t: 'control', action: 'resume', ts: t0 + 1 })))
        ws.send(JSON.stringify({ t: 'control', action: 'resume', ts: t0 + 3 }))
        ws.send(JSON.stringify(signed({ t: 'policy', policy: DEFAULT_POLICY, ts: t0 + 4 })))
      }),
    )
    const { link: l, events } = link(f.url)
    await sleep(400)
    expect(l.connected).toBe(true)
    expect(events.filter((e) => e === 'frame:approval.decision')).toHaveLength(1)
    expect(events.filter((e) => e === 'frame:control')).toHaveLength(1)
    expect(events.filter((e) => e === 'frame:policy')).toHaveLength(1)
  })
})
