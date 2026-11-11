import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../../src/shared/canonical'
import {
  deviceIdFor,
  fingerprint,
  generateKeyPair,
  handshakePayload,
  isPublicKey,
  loadPrivateKey,
  publicKeyFromPrivate,
  signBytes,
  signObject,
  timingSafeEqualStr,
  verifyBytes,
  verifyObject,
} from '../../src/shared/crypto'
import {
  ID_PATTERNS,
  base32,
  formatInviteCode,
  newAgentId,
  newApprovalId,
  newInviteCode,
  newMessageId,
  newRoomId,
  normalizeInviteCode,
  sanitizeName,
  ulid,
} from '../../src/shared/ids'
import { daemonSocketPath } from '../../src/shared/paths'
import { EnvelopeSchema, type UnsignedEnvelope } from '../../src/shared/protocol'

describe('ids', () => {
  it('encodes base32 like RFC test vectors (Crockford alphabet)', () => {
    expect(base32(Buffer.from(''))).toBe('')
    expect(base32(Buffer.from('f'))).toBe('cr')
    expect(base32(Buffer.from('foobar'))).toBe('csqpyrk1e8')
  })
  it('generates ids that match their patterns', () => {
    for (let i = 0; i < 200; i++) {
      expect(newAgentId()).toMatch(ID_PATTERNS.agent)
      expect(newMessageId()).toMatch(ID_PATTERNS.message)
      expect(newRoomId()).toMatch(ID_PATTERNS.room)
      expect(newApprovalId()).toMatch(ID_PATTERNS.approval)
    }
  })
  it('ulids sort by time', () => {
    const a = ulid(1_700_000_000_000)
    const b = ulid(1_700_000_000_001)
    expect(a < b).toBe(true)
    expect(a).toHaveLength(26)
  })
  it('sanitizes names', () => {
    expect(sanitizeName('My API Server!')).toBe('my-api-server')
    expect(sanitizeName('..hidden')).toBe('hidden')
    expect(sanitizeName('Café-Ünïcode')).toBe('cafe-unicode')
    expect(sanitizeName('***')).toBe('agent')
    expect(sanitizeName('a'.repeat(80))).toHaveLength(48)
    expect(sanitizeName('frankfurt-api.prod')).toBe('frankfurt-api.prod')
  })
  it('round-trips invite codes and tolerates typing variations', () => {
    const code = newInviteCode()
    const shown = formatInviteCode(code)
    expect(shown).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2}$/)
    expect(normalizeInviteCode(shown)).toBe(code)
    expect(normalizeInviteCode(` ${shown.toLowerCase()} `)).toBe(code)
    expect(normalizeInviteCode('IL0O-0000-00')).toBe('1100000000')
    expect(normalizeInviteCode('short')).toBeNull()
    expect(normalizeInviteCode('UUUU-UUUU-UU')).toBeNull()
  })
})

describe('canonicalJson', () => {
  it('sorts keys recursively and omits undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"y":2,"z":1}]},"b":1}',
    )
  })
  it('matches JSON round trips', () => {
    const v = { text: 'line\n"quoted" ✓', n: 1.5, t: true, f: false, z: null, arr: [] }
    expect(canonicalJson(JSON.parse(JSON.stringify(v)))).toBe(canonicalJson(v))
  })
  it('rejects unsupported values', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow()
    expect(() => canonicalJson({ d: new Date() })).toThrow()
    expect(() => canonicalJson(() => 1)).toThrow()
  })
})

describe('crypto', () => {
  const kp = generateKeyPair()
  const key = loadPrivateKey(kp.privateKeyPem)

  it('produces valid raw public keys and stable ids', () => {
    expect(isPublicKey(kp.publicKey)).toBe(true)
    expect(publicKeyFromPrivate(key)).toBe(kp.publicKey)
    expect(deviceIdFor(kp.publicKey)).toMatch(ID_PATTERNS.device)
    expect(deviceIdFor(kp.publicKey)).toBe(deviceIdFor(kp.publicKey))
    expect(fingerprint(kp.publicKey)).toMatch(/^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/)
  })
  it('signs and verifies bytes, rejecting tampering and garbage', () => {
    const sig = signBytes(key, 'hello')
    expect(verifyBytes(kp.publicKey, 'hello', sig)).toBe(true)
    expect(verifyBytes(kp.publicKey, 'hellO', sig)).toBe(false)
    expect(verifyBytes(generateKeyPair().publicKey, 'hello', sig)).toBe(false)
    expect(verifyBytes(kp.publicKey, 'hello', 'not-a-sig')).toBe(false)
    expect(verifyBytes('bad-key', 'hello', sig)).toBe(false)
  })
  it('signs envelopes that survive JSON transport and validate against the schema', () => {
    const deviceId = deviceIdFor(kp.publicKey)
    const unsigned: UnsignedEnvelope = {
      v: 1,
      id: newMessageId(),
      ts: Date.now(),
      from: { kind: 'agent', agentId: newAgentId(), deviceId },
      to: { kind: 'agent', agentId: newAgentId() },
      type: 'ask',
      text: 'Which fields do you need on GET /orders/:id?',
    }
    const env = { ...unsigned, sig: signObject(key, unsigned) }
    const wire = JSON.parse(JSON.stringify(env))
    expect(EnvelopeSchema.parse(wire)).toEqual(env)
    expect(verifyObject(kp.publicKey, wire)).toBe(true)
    expect(verifyObject(kp.publicKey, { ...wire, text: 'tampered' })).toBe(false)
    expect(verifyObject(kp.publicKey, { ...wire, extra: 1 })).toBe(false)
    expect(() => signObject(key, env)).toThrow()
  })
  it('builds distinct handshake payloads', () => {
    expect(handshakePayload.auth('h', 'n', 1)).not.toBe(handshakePayload.challenge('h', 'n', 1))
  })
  it('compares strings in constant time', () => {
    expect(timingSafeEqualStr('abc', 'abc')).toBe(true)
    expect(timingSafeEqualStr('abc', 'abd')).toBe(false)
    expect(timingSafeEqualStr('abc', 'abcd')).toBe(false)
  })
})

describe('paths', () => {
  it('falls back to a short per-home socket path when the home path is long', () => {
    const short = daemonSocketPath('/tmp/h')
    expect(short).toBe('/tmp/h/run/daemon.sock')
    const longHome = `/tmp/${'x'.repeat(120)}`
    const a = daemonSocketPath(longHome)
    const b = daemonSocketPath(`${longHome}y`)
    expect(Buffer.byteLength(a)).toBeLessThanOrEqual(100)
    expect(a).not.toBe(b)
  })
})
