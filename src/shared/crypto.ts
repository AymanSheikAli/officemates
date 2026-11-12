import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto'
import { canonicalJson } from './canonical'
import { base32 } from './ids'

const PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{43}$/
const SIG_RE = /^[A-Za-z0-9_-]{86}$/

export interface KeyPair {
  /** PKCS#8 PEM. Store with 0600 permissions. */
  privateKeyPem: string
  /** Raw 32-byte Ed25519 public key, base64url (the JWK "x" member). */
  publicKey: string
}

export function generateKeyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string }
  if (!jwk.x) throw new Error('ed25519 export failed')
  return { privateKeyPem: pem, publicKey: jwk.x }
}

export function loadPrivateKey(pem: string): KeyObject {
  const key = createPrivateKey({ key: pem, format: 'pem' })
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('expected an ed25519 private key')
  return key
}

export function publicKeyFromPrivate(key: KeyObject): string {
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { x?: string }
  if (!jwk.x) throw new Error('ed25519 export failed')
  return jwk.x
}

export function isPublicKey(value: string): boolean {
  return PUBLIC_KEY_RE.test(value) && Buffer.from(value, 'base64url').length === 32
}

const publicKeyCache = new Map<string, KeyObject>()

export function publicKeyObject(publicKey: string): KeyObject {
  const cached = publicKeyCache.get(publicKey)
  if (cached) return cached
  if (!isPublicKey(publicKey)) throw new Error('invalid ed25519 public key')
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' })
  if (publicKeyCache.size > 2048) publicKeyCache.clear()
  publicKeyCache.set(publicKey, key)
  return key
}

const toBuffer = (data: Uint8Array | string): Buffer =>
  typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)

export function signBytes(key: KeyObject, data: Uint8Array | string): string {
  return sign(null, toBuffer(data), key).toString('base64url')
}

/** Never throws: malformed keys or signatures simply fail verification. */
export function verifyBytes(publicKey: string, data: Uint8Array | string, sig: string): boolean {
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return false
  try {
    return verify(null, toBuffer(data), publicKeyObject(publicKey), Buffer.from(sig, 'base64url'))
  } catch {
    return false
  }
}

/** Signs canonicalJson(obj). The object must not contain its own `sig`. */
export function signObject(key: KeyObject, obj: object): string {
  if ('sig' in obj) throw new Error('signObject: remove sig before signing')
  return signBytes(key, canonicalJson(obj))
}

/** Verifies an object carrying a `sig` member over canonicalJson(obj without sig). */
export function verifyObject(publicKey: string, obj: { sig: string }): boolean {
  const { sig, ...rest } = obj
  let payload: string
  try {
    payload = canonicalJson(rest)
  } catch {
    return false
  }
  return verifyBytes(publicKey, payload, sig)
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(toBuffer(data)).digest('hex')
}

export function deviceIdFor(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest()
  return `d_${base32(digest).slice(0, 16)}`
}

/** Human-comparable key fingerprint: 80 bits as four groups of four base32 chars. */
export function fingerprint(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest()
  const s = base32(digest).slice(0, 16)
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}`
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab)
    return false
  }
  return timingSafeEqual(ab, bb)
}

/** Payloads signed during the device <-> hub handshake. */
export const handshakePayload = {
  challenge: (hubId: string, nonce: string, ts: number): string =>
    `officemates-challenge-v1|${hubId}|${nonce}|${ts}`,
  auth: (hubId: string, nonce: string, ts: number): string => `officemates-auth-v1|${hubId}|${nonce}|${ts}`,
  pairStatus: (deviceId: string, ts: number): string => `officemates-pair-status-v1|${deviceId}|${ts}`,
}

/**
 * Hub -> device frames that change what a machine does (the welcome with its peers and policy, approval
 * decisions, policy and pause/resume) are signed with the hub key for one device. The welcome is also
 * bound to the handshake nonce, so a relay on a plain ws:// link cannot swap or replay it.
 */
export const SIGNED_DEVICE_FRAMES: ReadonlySet<string> = new Set([
  'welcome',
  'approval.decision',
  'policy',
  'control',
])

export function signedFramePayload(deviceId: string, frame: Record<string, unknown>, nonce?: string): string {
  const { sig: _sig, ...rest } = frame
  return canonicalJson({ v: 'officemates-frame-v1', deviceId, ...(nonce ? { nonce } : {}), frame: rest })
}
