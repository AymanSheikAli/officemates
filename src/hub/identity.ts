import { createHash } from 'node:crypto'
import { generateKeyPair, loadPrivateKey, publicKeyFromPrivate } from '../shared/crypto'
import { base32, newOperatorId } from '../shared/ids'
import { type IssuedLoginLink, issueLoginLink, LOGIN_LINK_TTL_MS } from './admin'
import type { HubIdentity } from './core'
import type { HubDb } from './db'

const KEYS = {
  privateKey: 'hub_private_key',
  publicKey: 'hub_public_key',
  hubId: 'hub_id',
  name: 'hub_name',
  operatorId: 'operator_id',
  pageKeys: 'page_keys',
} as const

export const DEFAULT_HUB_NAME = 'officemates'

/** Stable hub id derived from the hub key, like device ids: h_ + 16 base32 chars. */
export function hubIdFor(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest()
  return `h_${base32(digest).slice(0, 16)}`
}

export interface HubInit {
  identity: HubIdentity
  /**
   * A one-time sign-in link, set when nobody could sign in otherwise: no live session and no unused
   * link. The first start always gets one.
   */
  loginLink?: IssuedLoginLink
}

/** Loads the hub identity, creating the key and ids on first run. */
export function initHub(db: HubDb, opts: { name?: string; now: number }): HubInit {
  return db.tx(() => {
    let pem = db.getMeta(KEYS.privateKey)
    if (!pem) {
      const kp = generateKeyPair()
      pem = kp.privateKeyPem
      db.setMeta(KEYS.privateKey, kp.privateKeyPem)
      db.setMeta(KEYS.publicKey, kp.publicKey)
    }
    const privateKey = loadPrivateKey(pem)
    const publicKey = publicKeyFromPrivate(privateKey)
    if (db.getMeta(KEYS.publicKey) !== publicKey) db.setMeta(KEYS.publicKey, publicKey)
    const id = hubIdFor(publicKey)
    if (db.getMeta(KEYS.hubId) !== id) db.setMeta(KEYS.hubId, id)
    const requested = opts.name?.trim().slice(0, 100)
    if (requested) db.setMeta(KEYS.name, requested)
    const name = db.getMeta(KEYS.name) ?? DEFAULT_HUB_NAME
    let operatorId = db.getMeta(KEYS.operatorId)
    if (!operatorId) {
      operatorId = newOperatorId()
      db.setMeta(KEYS.operatorId, operatorId)
    }
    if (!db.getMeta(KEYS.pageKeys)) {
      // Browsers that signed in before there were page keys have none, so their sessions are of no use.
      db.deleteAllSessions()
      db.setMeta(KEYS.pageKeys, '1')
    }
    const locked = db.countLiveSessions(opts.now) === 0 && db.countOpenLoginLinks(opts.now) === 0
    const loginLink = locked
      ? issueLoginLink(db, { ttlMs: LOGIN_LINK_TTL_MS, actor: 'hub', now: opts.now })
      : undefined
    const identity: HubIdentity = { id, name, publicKey, privateKey, operatorId }
    return loginLink ? { identity, loginLink } : { identity }
  })
}
