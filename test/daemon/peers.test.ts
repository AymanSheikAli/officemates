import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PeerKeys } from '../../src/daemon/peers'
import { deviceIdFor, generateKeyPair, loadPrivateKey, signObject } from '../../src/shared/crypto'
import { newMessageId } from '../../src/shared/ids'
import type { Envelope, MachineInfo, UnsignedEnvelope } from '../../src/shared/protocol'
import { MemoryLogger, tempDir } from './helpers'

function device() {
  const kp = generateKeyPair()
  return {
    key: loadPrivateKey(kp.privateKeyPem),
    publicKey: kp.publicKey,
    deviceId: deviceIdFor(kp.publicKey),
  }
}

function machine(
  d: { deviceId: string; publicKey: string },
  status: MachineInfo['status'] = 'approved',
): MachineInfo {
  return {
    deviceId: d.deviceId,
    name: 'peer',
    hostname: 'peer.local',
    platform: 'linux',
    publicKey: d.publicKey,
    fingerprint: 'x',
    status,
    online: true,
    version: '0',
    createdAt: 0,
    lastSeenAt: 0,
  }
}

function signed(by: ReturnType<typeof device>, from: Envelope['from'], text = 'hi'): Envelope {
  const unsigned: UnsignedEnvelope = {
    v: 1,
    id: newMessageId(),
    ts: Date.now(),
    from,
    to: { kind: 'agent', agentId: 'a_0123456789abcdef' },
    type: 'chat',
    text,
  }
  return { ...unsigned, sig: signObject(by.key, unsigned) }
}

describe('peer keys (TOFU)', () => {
  const own = device()
  const hub = device()
  const ownRef = { deviceId: own.deviceId, publicKey: own.publicKey }

  it('pins on first sight, persists, and accepts the same key again', () => {
    const dir = tempDir('omp-')
    const file = join(dir, 'peers.json')
    const p = new PeerKeys(file, new MemoryLogger())
    const peer = device()
    expect(p.pin(peer.deviceId, peer.publicKey, 'laptop')).toBe(true)
    expect(p.pin(peer.deviceId, peer.publicKey)).toBe(true)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { peers: Record<string, { publicKey: string }> }
    expect(saved.peers[peer.deviceId]?.publicKey).toBe(peer.publicKey)
    const again = new PeerKeys(file, new MemoryLogger())
    again.load()
    expect(again.get(peer.deviceId)?.publicKey).toBe(peer.publicKey)
  })

  it('refuses a key that does not hash to the device id, loudly', () => {
    const log = new MemoryLogger()
    const p = new PeerKeys(join(tempDir('omp-'), 'peers.json'), log)
    const peer = device()
    const other = device()
    expect(p.pin(peer.deviceId, other.publicKey)).toBe(false)
    expect(log.text()).toContain('SECURITY')
    expect(p.get(peer.deviceId)).toBeUndefined()
  })

  it('verifies agent envelopes against the pinned key, using the sender key from the hub once', () => {
    const p = new PeerKeys(join(tempDir('omp-'), 'peers.json'), new MemoryLogger())
    const peer = device()
    const env = signed(peer, { kind: 'agent', agentId: 'a_1111111111111111', deviceId: peer.deviceId })
    expect(p.verifyEnvelope(env, undefined, ownRef, hub.publicKey)).toMatchObject({ ok: false, alert: false })
    expect(p.verifyEnvelope(env, peer.publicKey, ownRef, hub.publicKey)).toEqual({ ok: true })
    expect(p.verifyEnvelope(env, undefined, ownRef, hub.publicKey)).toEqual({ ok: true })
  })

  it('rejects a tampered envelope and a substituted sender key', () => {
    const log = new MemoryLogger()
    const p = new PeerKeys(join(tempDir('omp-'), 'peers.json'), log)
    const peer = device()
    p.observeMachines([machine(peer)])
    const env = signed(peer, { kind: 'agent', agentId: 'a_1111111111111111', deviceId: peer.deviceId })
    const tampered = { ...env, text: 'rm -rf /' }
    expect(p.verifyEnvelope(tampered, undefined, ownRef, hub.publicKey)).toMatchObject({
      ok: false,
      reason: 'invalid device signature',
      alert: true,
    })
    // A compromised hub swapping in its own key for the sender.
    const forger = device()
    const forged = signed(forger, { kind: 'agent', agentId: 'a_1111111111111111', deviceId: peer.deviceId })
    expect(p.verifyEnvelope(forged, forger.publicKey, ownRef, hub.publicKey).ok).toBe(false)
    expect(p.verifyEnvelope(forged, undefined, ownRef, hub.publicKey).ok).toBe(false)
    expect(log.text()).toContain('SECURITY')
  })

  it('refuses messages from revoked machines', () => {
    const p = new PeerKeys(join(tempDir('omp-'), 'peers.json'), new MemoryLogger())
    const peer = device()
    p.observeMachines([machine(peer)])
    p.observeMachines([machine(peer, 'revoked')])
    const env = signed(peer, { kind: 'agent', agentId: 'a_1111111111111111', deviceId: peer.deviceId })
    expect(p.verifyEnvelope(env, undefined, ownRef, hub.publicKey)).toMatchObject({
      ok: false,
      reason: 'sender machine was revoked',
    })
  })

  it('verifies operator and system envelopes with the pinned hub key, own messages with our key', () => {
    const p = new PeerKeys(join(tempDir('omp-'), 'peers.json'), new MemoryLogger())
    const op = signed(hub, { kind: 'operator', operatorId: 'o_0123456789abcdef' })
    const sys = signed(hub, { kind: 'system' })
    expect(p.verifyEnvelope(op, undefined, ownRef, hub.publicKey)).toEqual({ ok: true })
    expect(p.verifyEnvelope(sys, undefined, ownRef, hub.publicKey)).toEqual({ ok: true })
    const fakeHub = device()
    const fakeOp = signed(fakeHub, { kind: 'operator', operatorId: 'o_0123456789abcdef' })
    expect(p.verifyEnvelope(fakeOp, undefined, ownRef, hub.publicKey)).toMatchObject({
      ok: false,
      alert: true,
    })
    const mine = signed(own, { kind: 'agent', agentId: 'a_2222222222222222', deviceId: own.deviceId })
    expect(p.verifyEnvelope(mine, undefined, ownRef, hub.publicKey)).toEqual({ ok: true })
  })
})
