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
import { AmountWindow } from './ratelimit'

type ArtifactPut = Extract<DeviceToHubFrame, { t: 'artifact.put' }>

const MB = 1024 * 1024

export class Artifacts {
  private readonly bytes = new AmountWindow(60_000)

  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  /** Housekeeping: limiter memory, and only the newest versions of each artifact are kept. */
  prune(now: number): void {
    this.bytes.prune(now)
    const removed = this.db.pruneArtifactVersions(this.core.limits.artifactVersionsKept)
    if (removed > 0) this.core.log.info('removed old artifact versions', { removed })
  }

  /** Operator action. Returns how many versions were deleted. */
  remove(name: string, version: number | undefined, actor: string): number {
    const deleted = this.db.deleteArtifacts(name, version)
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

  /** Per-machine upload budget and storage quota, and the hub-wide quota. */
  private checkBudget(deviceId: string, size: number, now: number): void {
    const limits = this.core.limits
    const wait = this.bytes.retryAfter(deviceId, size, limits.deviceArtifactBytesPerMinute, now)
    if (wait !== 0) {
      throw new OfficematesError(
        'rate_limited',
        `slow down: the agents on this machine may upload at most ${Math.floor(limits.deviceArtifactBytesPerMinute / MB)} MB of artifacts per minute`,
        wait > 0 ? { retryAfterMs: wait } : {},
      )
    }
    if (this.db.artifactBytes(deviceId) + size > limits.deviceArtifactQuota) {
      throw new OfficematesError(
        'too_large',
        `this machine's artifact storage on the hub is full (${Math.floor(limits.deviceArtifactQuota / MB)} MB); ask the operator to delete old artifacts`,
      )
    }
    if (this.db.artifactBytes() + size > limits.hubArtifactQuota) {
      throw new OfficematesError('too_large', "the hub's artifact storage is full; ask the operator")
    }
  }

  /** Stores a new version. The device signs {by, name, mime, sha256, roomId, note}; content is bound by sha256. */
  put(deviceId: string, frame: ArtifactPut, now: number): ArtifactMeta {
    const agent = this.core.directory.ownAgent(deviceId, frame.by)
    const device = this.db.getDevice(deviceId)
    if (device?.status !== 'approved') throw new OfficematesError('forbidden', 'machine is not approved')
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
    if (frame.roomId !== undefined) {
      const room = this.db.getRoom(frame.roomId)
      if (room?.kind !== 'meeting') throw new OfficematesError('not_found', 'unknown meeting')
      if (room.status === 'ended') throw new OfficematesError('conflict', 'this meeting has ended')
      if (!this.db.isActiveMember(room.id, 'agent', agent.id)) {
        throw new OfficematesError('forbidden', 'you are not in this meeting')
      }
    }
    this.checkBudget(deviceId, bytes.length, now)
    this.core.messaging.rateCheck(agent, now)
    this.bytes.add(deviceId, bytes.length, now)
    const meta = this.db.tx(() => {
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
