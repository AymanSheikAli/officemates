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

type ArtifactPut = Extract<DeviceToHubFrame, { t: 'artifact.put' }>

export class Artifacts {
  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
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
    this.core.messaging.rateCheck(agent.id, now)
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
