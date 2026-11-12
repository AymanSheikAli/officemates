import { existsSync } from 'node:fs'
import { readJsonFile, writeJsonAtomic } from '../shared/config'
import { deviceIdFor, isPublicKey, verifyBytes, verifyObject } from '../shared/crypto'
import type { Logger } from '../shared/log'
import type { Envelope, MachineInfo } from '../shared/protocol'

// Trust-on-first-use pins for peer device keys (peers.json). A device id is derived from its key, so a
// key that does not hash to the claimed id is rejected outright; a pinned key that changes is rejected
// with a loud log. Agent envelopes are verified against the pinned device key, operator and system
// envelopes against the hub key pinned at pairing. A compromised hub can therefore not forge messages
// from another machine.

export interface PeerRecord {
  publicKey: string
  name?: string
  firstSeen: number
  revoked?: boolean
}

export type VerifyResult = { ok: true } | { ok: false; reason: string; alert: boolean }

/** Which machine an agent lives on, pinned the first time it is seen. Agent ids never move machines. */
export interface AgentPin {
  deviceId: string
  firstSeen: number
}

interface PeersFile {
  version: 1
  peers: Record<string, PeerRecord>
  agents?: Record<string, AgentPin>
}

export class PeerKeys {
  private readonly peers = new Map<string, PeerRecord>()
  private readonly agents = new Map<string, AgentPin>()

  constructor(
    private readonly file: string,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = readJsonFile(this.file) as Partial<PeersFile>
      for (const [id, rec] of Object.entries(raw.peers ?? {})) {
        if (
          rec &&
          typeof rec.publicKey === 'string' &&
          isPublicKey(rec.publicKey) &&
          deviceIdFor(rec.publicKey) === id
        ) {
          this.peers.set(id, rec)
        }
      }
      for (const [agentId, pin] of Object.entries(raw.agents ?? {})) {
        if (pin && typeof pin.deviceId === 'string' && typeof pin.firstSeen === 'number')
          this.agents.set(agentId, { deviceId: pin.deviceId, firstSeen: pin.firstSeen })
      }
    } catch (e) {
      this.log.warn('peers.json is unreadable; starting with no pinned keys', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  get(deviceId: string): PeerRecord | undefined {
    return this.peers.get(deviceId)
  }

  get size(): number {
    return this.peers.size
  }

  /** Pinned machines with this name (a second one with the same name is worth telling apart). */
  namedLike(name: string): number {
    let n = 0
    for (const r of this.peers.values()) if (r.name === name) n++
    return n
  }

  agentDevice(agentId: string): AgentPin | undefined {
    return this.agents.get(agentId)
  }

  /**
   * Pins agentId -> deviceId on first sight (directory or first verified message). Returns false, loudly,
   * when the agent was pinned to another machine: a hub cannot move an agent's identity to a new key.
   */
  pinAgent(agentId: string, deviceId: string): boolean {
    const cur = this.agents.get(agentId)
    if (cur) {
      if (cur.deviceId === deviceId) return true
      this.log.error('SECURITY: an agent appeared on a different machine than the one pinned; refusing it', {
        agentId,
        pinned: cur.deviceId,
        claimed: deviceId,
      })
      return false
    }
    this.agents.set(agentId, { deviceId, firstSeen: this.now() })
    this.save()
    return true
  }

  /** Pins a key on first sight. Returns false (and logs loudly) when the key cannot belong to the device. */
  pin(deviceId: string, publicKey: string, name?: string): boolean {
    if (!isPublicKey(publicKey) || deviceIdFor(publicKey) !== deviceId) {
      this.log.error('SECURITY: a key does not match its device id; refusing it', { deviceId })
      return false
    }
    const cur = this.peers.get(deviceId)
    if (cur) {
      if (cur.publicKey !== publicKey) {
        this.log.error('SECURITY: device key changed for a pinned peer; refusing it', { deviceId })
        return false
      }
      if (name && cur.name !== name) {
        cur.name = name
        this.save()
      }
      return true
    }
    const rec: PeerRecord = { publicKey, firstSeen: this.now() }
    if (name) rec.name = name
    this.peers.set(deviceId, rec)
    this.log.info('pinned peer device key', { deviceId, name })
    this.save()
    return true
  }

  /** Machine lists from the hub (welcome, peers): pin new keys, remember revocations. */
  observeMachines(machines: readonly MachineInfo[]): void {
    let changed = false
    for (const m of machines) {
      if (!this.pin(m.deviceId, m.publicKey, m.name)) continue
      const rec = this.peers.get(m.deviceId)
      if (rec && m.status === 'revoked' && !rec.revoked) {
        rec.revoked = true
        changed = true
        this.log.warn('peer machine revoked', { deviceId: m.deviceId, name: m.name })
      }
    }
    if (changed) this.save()
  }

  verifyEnvelope(
    env: Envelope,
    senderPublicKey: string | undefined,
    own: { deviceId: string; publicKey: string },
    hubPublicKey: string,
  ): VerifyResult {
    const from = env.from
    if (from.kind !== 'agent') {
      return verifyObject(hubPublicKey, env)
        ? { ok: true }
        : { ok: false, reason: `invalid hub signature on a ${from.kind} message`, alert: true }
    }
    const pinned = this.agents.get(from.agentId)
    if (pinned && pinned.deviceId !== from.deviceId) {
      return { ok: false, reason: 'the agent is pinned to another machine', alert: true }
    }
    let key: string
    if (from.deviceId === own.deviceId) {
      key = own.publicKey
    } else {
      if (senderPublicKey !== undefined && !this.pin(from.deviceId, senderPublicKey)) {
        return { ok: false, reason: 'sender key does not match the pinned key for its device', alert: true }
      }
      const rec = this.peers.get(from.deviceId)
      if (!rec) return { ok: false, reason: 'unknown sender device (no pinned key)', alert: false }
      if (rec.revoked) return { ok: false, reason: 'sender machine was revoked', alert: false }
      key = rec.publicKey
    }
    if (!verifyObject(key, env)) return { ok: false, reason: 'invalid device signature', alert: true }
    if (!pinned) this.pinAgent(from.agentId, from.deviceId)
    return { ok: true }
  }

  /** Verifies an artifact.put signature (by an agent) against the pinned key of the agent's machine. */
  verifyArtifact(
    by: { agentId: string; deviceId: string },
    payload: string,
    sig: string | undefined,
    own: { deviceId: string; publicKey: string },
  ): boolean {
    if (!sig) return false
    const pinned = this.agents.get(by.agentId)
    if (pinned && pinned.deviceId !== by.deviceId) return false
    const key = by.deviceId === own.deviceId ? own.publicKey : this.peers.get(by.deviceId)?.publicKey
    return key !== undefined && verifyBytes(key, payload, sig)
  }

  private save(): void {
    const out: PeersFile = {
      version: 1,
      peers: Object.fromEntries(this.peers),
      agents: Object.fromEntries(this.agents),
    }
    try {
      writeJsonAtomic(this.file, out)
    } catch (e) {
      this.log.warn('cannot write peers.json', { error: e instanceof Error ? e.message : String(e) })
    }
  }
}
