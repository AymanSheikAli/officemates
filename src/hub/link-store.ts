import { deviceIdFor, fingerprint, generateKeyPair, randomToken, sha256Hex } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { isReservedName, newAgentId, newLinkId, sanitizeName } from '../shared/ids'
import { LINK_PLATFORM, type LinkInfo } from '../shared/protocol'
import { VERSION } from '../shared/version'
import { withDataDir } from './admin'
import type { HubDb } from './db'
import { deleteLink, insertLink, type LinkRow, linkOfToken, listLinks } from './db-links'
import { freeSeat, reservedNameText, uniqueName } from './names'

// Creating, listing and removing links in the database. The command line does this on the data directory of
// a hub that may be running; the hub does it for the browser, and notices what the command line changed
// (links.ts).

/** Every link is an agent in each welcome and snapshot. */
export const LINKS_MAX = 64

const TOKEN_PATTERN = /^omk_[A-Za-z0-9_-]{43}$/

/** The machine record all links live on: which device it is, and the key the hub signs their messages with. */
const MACHINE_KEYS = { deviceId: 'link_device_id', privateKey: 'link_private_key' } as const

const MACHINE_NAME = 'mcp'

export interface IssuedLink {
  link: LinkRow
  /** Shown once; the hub keeps only its hash. */
  token: string
}

export function linkInfo(l: LinkRow): LinkInfo {
  const info: LinkInfo = {
    linkId: l.id,
    agentId: l.agentId,
    name: l.name,
    peerTalk: l.peerTalk,
    createdAt: l.createdAt,
  }
  if (l.lastUsedAt !== null) info.lastUsedAt = l.lastUsedAt
  if (l.client !== null) info.client = l.client
  return info
}

const hashToken = (token: string): string => sha256Hex(`officemates-link-v1|${token}`)

export function findLinkByToken(db: HubDb, token: string): LinkRow | undefined {
  return TOKEN_PATTERN.test(token) ? linkOfToken(db, hashToken(token)) : undefined
}

export const linkMachineId = (db: HubDb): string | undefined => db.getMeta(MACHINE_KEYS.deviceId)
export const linkMachineKey = (db: HubDb): string | undefined => db.getMeta(MACHINE_KEYS.privateKey)

/** The links' machine, created with the first link. It is known by its id, never by its name or platform. */
function ensureLinkMachine(db: HubDb, now: number): string {
  const existing = linkMachineId(db)
  if (existing !== undefined) return existing
  const { publicKey, privateKeyPem } = generateKeyPair()
  const id = deviceIdFor(publicKey)
  db.insertDevice({
    id,
    name: uniqueName(MACHINE_NAME, (n) => db.deviceNameTaken(n, null)),
    publicKey,
    fingerprint: fingerprint(publicKey),
    hostname: 'hub',
    platform: LINK_PLATFORM,
    status: 'approved',
    version: VERSION,
    createdAt: now,
    approvedAt: now,
    revokedAt: null,
    lastSeenAt: now,
  })
  db.setMeta(MACHINE_KEYS.privateKey, privateKeyPem)
  db.setMeta(MACHINE_KEYS.deviceId, id)
  return id
}

function requireLinkName(db: HubDb, raw: string): string {
  const name = sanitizeName(raw, '')
  if (!name) throw new OfficematesError('bad_request', 'A connection needs a name with letters or digits.')
  if (isReservedName(name)) throw new OfficematesError('bad_request', reservedNameText(name))
  if (listLinks(db).some((l) => l.name === name)) {
    throw new OfficematesError('conflict', `There is already a connection called '${name}'.`)
  }
  return name
}

/** Creates the link, its agent and its token. `detail` adds to the audit row (who asked, from where). */
export function issueLink(
  db: HubDb,
  opts: { name: string; peerTalk: boolean },
  actor: string,
  now: number,
  detail: Record<string, unknown> = {},
): IssuedLink {
  return db.tx(() => {
    const name = requireLinkName(db, opts.name)
    if (listLinks(db).length >= LINKS_MAX) {
      throw new OfficematesError(
        'conflict',
        `There are already ${LINKS_MAX} connections. Remove one you no longer use first.`,
      )
    }
    const deviceId = ensureLinkMachine(db, now)
    const token = `omk_${randomToken(32)}`
    const link: LinkRow = {
      id: newLinkId(),
      agentId: newAgentId(),
      name,
      peerTalk: opts.peerTalk,
      createdAt: now,
      lastUsedAt: null,
      client: null,
    }
    db.upsertAgent({
      id: link.agentId,
      deviceId,
      name,
      role: null,
      vendor: 'other',
      mode: 'interactive',
      cwd: null,
      project: null,
      model: null,
      tools: true,
      seat: freeSeat(db.usedSeats(deviceId)),
      level: null,
      createdAt: now,
      lastSeenAt: now,
      online: false,
      status: { state: 'offline', since: now },
    })
    insertLink(db, {
      id: link.id,
      agentId: link.agentId,
      tokenHash: hashToken(token),
      peerTalk: link.peerTalk,
      createdAt: now,
    })
    db.appendAudit({
      ts: now,
      actor,
      action: 'link.create',
      target: link.id,
      detail: { ...detail, name, agentId: link.agentId, peerTalk: link.peerTalk },
    })
    return { link, token }
  })
}

/** Removes the link and its agent, so its token stops working. What it had not read is given up. */
export function removeLink(
  db: HubDb,
  link: LinkRow,
  actor: string,
  now: number,
  detail: Record<string, unknown> = {},
): void {
  db.tx(() => {
    deleteLink(db, link.id)
    db.forgetAgent(link.agentId, now)
    db.appendAudit({
      ts: now,
      actor,
      action: 'link.revoke',
      target: link.id,
      detail: { ...detail, name: link.name, agentId: link.agentId },
    })
  })
}

/** CLI: `officemates link <name>`. A running hub accepts the token at once and shows it within seconds. */
export function createLinkInDataDir(dataDir: string, opts: { name: string; peerTalk: boolean }): IssuedLink {
  return withDataDir(dataDir, (db) => issueLink(db, opts, 'cli', Date.now()))
}

/** CLI: `officemates link --list`. */
export function listLinksInDataDir(dataDir: string): LinkInfo[] {
  return withDataDir(dataDir, (db) => listLinks(db).map(linkInfo))
}

/**
 * CLI: `officemates link --revoke <name>`. False when there is no such link. A running hub refuses the token
 * at once and ends open calls within seconds.
 */
export function revokeLinkInDataDir(dataDir: string, name: string): boolean {
  return withDataDir(dataDir, (db) => {
    const link = listLinks(db).find((l) => l.name === sanitizeName(name, ''))
    if (link) removeLink(db, link, 'cli', Date.now())
    return link !== undefined
  })
}
