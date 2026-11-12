import { existsSync } from 'node:fs'
import { readJsonFile, writeJsonAtomic } from '../shared/config'
import type { Logger } from '../shared/log'

// Artifacts this machine's agents shared or were told about (artifact messages). The device protocol
// has no artifact listing, so `artifact list` answers from this index.

export interface ArtifactRecord {
  name: string
  version: number
  mime: string
  size: number
  sha256: string
  by: string
  roomId?: string
  meeting?: string
  note?: string
  at: number
}

const MAX_RECORDS = 500

export class ArtifactIndex {
  private records: ArtifactRecord[] = []
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly file: string,
    private readonly log: Logger,
  ) {}

  load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = readJsonFile(this.file) as { artifacts?: ArtifactRecord[] }
      this.records = (raw.artifacts ?? []).filter(
        (r) =>
          r && typeof r.name === 'string' && typeof r.version === 'number' && typeof r.sha256 === 'string',
      )
    } catch (e) {
      this.log.warn('artifact index is unreadable', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  record(rec: ArtifactRecord): void {
    this.records = this.records.filter((r) => !(r.name === rec.name && r.version === rec.version))
    this.records.push(rec)
    if (this.records.length > MAX_RECORDS) this.records = this.records.slice(-MAX_RECORDS)
    this.schedule()
  }

  /** Newest first; optionally only one meeting's. */
  list(roomId?: string): ArtifactRecord[] {
    const rows = roomId ? this.records.filter((r) => r.roomId === roomId) : this.records
    return [...rows].sort((a, b) => b.at - a.at)
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.save()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.save()
    }, 200)
    this.timer.unref()
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, { version: 1, artifacts: this.records })
    } catch (e) {
      this.log.warn('cannot write the artifact index', { error: e instanceof Error ? e.message : String(e) })
    }
  }
}
