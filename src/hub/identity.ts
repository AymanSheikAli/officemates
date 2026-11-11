import { createHash } from 'node:crypto'
import { generateKeyPair, loadPrivateKey, publicKeyFromPrivate } from '../shared/crypto'
import { base32, newOperatorId } from '../shared/ids'
import { ADMIN_TOKEN_KEY, setAdminToken } from './admin'
import type { HubIdentity } from './core'
import type { HubDb } from './db'

const KEYS = {
  privateKey: 'hub_private_key',
  publicKey: 'hub_public_key',
  hubId: 'hub_id',
  name: 'hub_name',
  operatorId: 'operator_id',
} as const

export const DEFAULT_HUB_NAME = 'officemates'

/** Stable hub id derived from the hub key, like device ids: h_ + 16 base32 chars. */
export function hubIdFor(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest()
  return `h_${base32(digest).slice(0, 16)}`
}

export interface HubInit {
  identity: HubIdentity
  /** Only set when this call created the admin token (first run). */
  adminToken?: string
}

/** Loads the hub identity, creating the key, ids and admin token on first run. */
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
    const adminToken =
      db.getMeta(ADMIN_TOKEN_KEY) === undefined ? setAdminToken(db, 'hub', opts.now) : undefined
    const identity: HubIdentity = { id, name, publicKey, privateKey, operatorId }
    return adminToken ? { identity, adminToken } : { identity }
  })
}
