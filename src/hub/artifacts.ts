import { canonicalJson } from '../shared/canonical'
import { sha256Hex, verifyBytes } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { LIMITS } from '../shared/limits'
import {
  type ArtifactMeta,
  artifactSigningPayload,
  type DeviceToHubFrame,
  type Principal,
} from '../shared/protocol'
import type { HubCore } from './core'
import { type AgentRow, type Party, partyPath } from './db'
import { AmountWindow } from './ratelimit'

type ArtifactPut = Extract<DeviceToHubFrame, { t: 'artifact.put' }>

const MB = 1024 * 1024

export class Artifacts {
  private readonly bytes = new AmountWindow(60_000)

  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  /**
   * Housekeeping: limiter memory, and only the newest versions of each artifact (per uploading machine or
   * linked app) are kept. Versions a stored message points at stay until that message is gone.
   */
  prune(now: number): void {
    this.bytes.prune(now)
    const removed = this.db.pruneArtifactVersions(
      this.core.limits.artifactVersionsKept,
      this.core.links.machineId,
    )
    if (removed > 0) this.core.log.info('removed old artifact versions', { removed })
  }

  /** Operator action. Returns how many versions were deleted. Deleting every version frees the name. */
  remove(name: string, version: number | undefined, actor: string): number {
    const deleted = this.db.tx(() => {
      const n = this.db.deleteArtifacts(name, version)
      this.db.releaseArtifactNameIfEmpty(name)
      return n
    })
    if (deleted === 0) {
      throw new OfficematesError(
        'not_found',
        version === undefined ? `no artifact '${name}'` : `no ${name} v${version}`,
      )
    }
    this.core.audit(actor, 'artifact.delete', name, {
      ...(version === undefined ? {} : { version }),
      deleted,
    })
    return deleted
  }

  /**
   * Operator action: lets machines other than the one that first shared `name` add versions of it (or
   * takes that back). Without it, only the first machine can.
   */
  allowOthers(name: string, allowed: boolean, actor: string): void {
    if (!this.db.setArtifactOthersMayAdd(name, allowed)) {
      throw new OfficematesError('not_found', `no artifact '${name}'`)
    }
    this.core.audit(actor, 'artifact.others', name, { allowed })
  }

  /** Upload budget and storage quota of a machine or a linked app, and the hub-wide quota. */
  private checkBudget(party: Party, size: number, now: number): void {
    const limits = this.core.limits
    const [, key] = partyPath(party)
    const wait = this.bytes.retryAfter(key, size, limits.deviceArtifactBytesPerMinute, now)
    if (wait !== 0) {
      throw new OfficematesError(
        'rate_limited',
        `slow down: the agents on this computer may upload at most ${Math.floor(limits.deviceArtifactBytesPerMinute / MB)} MB of artifacts per minute`,
        wait > 0 ? { retryAfterMs: wait } : {},
      )
    }
    if (this.db.artifactBytes(party) + size > limits.deviceArtifactQuota) {
      throw new OfficematesError(
        'too_large',
        `the space for artifacts of this computer is full (${Math.floor(limits.deviceArtifactQuota / MB)} MB); ask the operator to delete old artifacts`,
      )
    }
    if (this.db.artifactBytes() + size > limits.hubArtifactQuota) {
      throw new OfficematesError(
        'too_large',
        'the space for artifacts in the office is full; ask the operator to delete old ones',
      )
    }
  }

  /**
   * A name belongs to the machine that first shared it, or to the linked app: a version added by another
   * would be served as the newest one to everyone who asks for that name.
   */
  private checkOwner(name: string, agent: AgentRow): void {
    const owner = this.db.getArtifactOwner(name)
    if (!owner || owner.othersMayAdd) return
    const linked = this.core.links.isLinkMachine(owner.deviceId)
    if (linked ? owner.agentId === agent.id : owner.deviceId === agent.deviceId) return
    const first =
      linked && owner.agentId !== null
        ? `by ${this.core.handleOf(owner.agentId)}, so only that agent`
        : `from the computer ${this.db.getDevice(owner.deviceId)?.name ?? owner.deviceId}, so only that computer`
    throw new OfficematesError(
      'forbidden',
      `'${name}' was first shared ${first} can add versions of it. Share yours under another name.`,
    )
  }

  /** Whether this agent may store `size` bytes under this name now; throws the reason when it may not. */
  check(agent: AgentRow, name: string, size: number, now: number): void {
    this.checkOwner(name, agent)
    this.checkBudget(this.core.links.partyOf(agent), size, now)
    this.core.messaging.checkRate(agent, now)
  }

  /** Stores a new version. The device signs {by, name, mime, sha256, roomId, note}; content is bound by sha256. */
  put(deviceId: string, frame: ArtifactPut, now: number): ArtifactMeta {
    const agent = this.core.directory.ownAgent(deviceId, frame.by)
    const device = this.db.getDevice(deviceId)
    if (device?.status !== 'approved') throw new OfficematesError('forbidden', 'computer is not approved')
    const bytes = Buffer.from(frame.content, 'utf8')
    if (bytes.length > LIMITS.ARTIFACT_MAX) {
      throw new OfficematesError('too_large', `artifacts are limited to ${LIMITS.ARTIFACT_MAX} bytes`)
    }
    const sha256 = sha256Hex(bytes)
    const by: Principal = { kind: 'agent', agentId: agent.id, deviceId }
    const payload = artifactSigningPayload({
      by,
      name: frame.name,
      mime: frame.mime,
      sha256,
      roomId: frame.roomId,
      note: frame.note,
    })
    if (!verifyBytes(device.publicKey, canonicalJson(payload), frame.sig)) {
      throw new OfficematesError('forbidden', 'invalid artifact signature')
    }
    this.check(agent, frame.name, bytes.length, now)
    if (frame.roomId !== undefined) {
      const room = this.db.getRoom(frame.roomId)
      if (room?.kind !== 'meeting') throw new OfficematesError('not_found', 'unknown meeting')
      if (room.status === 'ended') throw new OfficematesError('conflict', 'this meeting has ended')
      if (!this.db.isActiveMember(room.id, 'agent', agent.id)) {
        throw new OfficematesError('forbidden', 'you are not in this meeting')
      }
    }
    this.core.messaging.countMessage(agent, now)
    this.bytes.add(partyPath(this.core.links.partyOf(agent))[1], bytes.length, now)
    const meta = this.db.tx(() => {
      this.db.claimArtifactName(frame.name, agent, now)
      const m: ArtifactMeta = {
        name: frame.name,
        version: this.db.nextArtifactVersion(frame.name),
        mime: frame.mime,
        size: bytes.length,
        sha256,
        by,
        createdAt: now,
      }
      if (frame.roomId !== undefined) m.roomId = frame.roomId
      if (frame.note !== undefined) m.note = frame.note
      this.db.insertArtifact(m, bytes, frame.sig)
      return m
    })
    this.core.toUis({ t: 'artifact.update', artifact: meta })
    return meta
  }

  get(name: string, version?: number): { artifact: ArtifactMeta; content: string; sig?: string } {
    const rec = this.db.getArtifact(name, version)
    if (!rec) {
      throw new OfficematesError(
        'not_found',
        version === undefined ? `no artifact '${name}'` : `no ${name} v${version}`,
      )
    }
    // The uploader's device signature travels along, so readers can check it against their pinned key.
    return { artifact: rec.meta, content: rec.content, ...(rec.sig ? { sig: rec.sig } : {}) }
  }
}
