import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  GATE_BEAT_MS,
  GATE_FILE_VERSION,
  type GateFile,
  gateDir,
  gateFilePath,
  readGateFile,
} from '../hooks/gate-file'
import type { Logger } from '../shared/log'

// Writes the gate file (src/hooks/gate-file.ts) for this MCP server's Claude Code session while the session
// holds colleague text, and refreshes it every GATE_BEAT_MS with the time of the last good daemon round trip.
// The guard hook refuses tool calls when the file goes stale: this server was killed or stopped, or the
// daemon stopped answering.

export interface GateMarkerOptions {
  home: string
  /** The Claude Code process: this server's parent, until the daemon knows better (see follow). */
  claudePid: number
  mcpPid: number
  /** A cheap round trip to the daemon; true when it answered. */
  ping: () => Promise<boolean>
  /** A file of an earlier server was taken over; the conversation it names, when known. */
  onAdopted?: (sessionId: string | undefined) => void
  log: Logger
  now?: () => number
  beatMs?: number
}

export class GateMarker {
  private active = false
  private timer: NodeJS.Timeout | undefined
  private since = 0
  private daemonAt = 0
  private sessionId: string | undefined
  private beating = false
  private readonly now: () => number
  private claudePid: number

  constructor(private readonly opts: GateMarkerOptions) {
    this.now = opts.now ?? Date.now
    this.claudePid = opts.claudePid
  }

  get path(): string {
    return gateFilePath(this.opts.home, this.claudePid)
  }

  get isActive(): boolean {
    return this.active
  }

  /** Claude Code started this server through a wrapper (npx, a shell): the guard looks for its own parent. */
  follow(claudePid: number | undefined): void {
    if (claudePid === undefined || claudePid === this.claudePid) return
    const { active, sessionId } = this
    this.deactivate()
    this.claudePid = claudePid
    if (!this.adopt(sessionId) && active) this.activate(sessionId)
  }

  /**
   * Takes over a file an earlier MCP server of this same Claude Code process left (it was killed and the
   * user reconnected it): the conversation still holds colleague text. Returns true when it did.
   * Files of Claude Code processes that are gone are removed on the way.
   */
  adopt(sessionId: string | undefined): boolean {
    this.sweep()
    const old = readGateFile(this.path)
    if (old === undefined) return false
    if (old !== 'damaged' && old.sessionId && sessionId && old.sessionId !== sessionId) {
      // Another conversation of this process (or a reused pid): not ours to keep.
      this.remove()
      return false
    }
    this.since = old === 'damaged' ? this.now() : old.since
    this.activate(old === 'damaged' ? sessionId : (old.sessionId ?? sessionId))
    this.opts.onAdopted?.(this.sessionId)
    return true
  }

  /** The session holds colleague text: write the file now and keep it fresh. */
  activate(sessionId: string | undefined): void {
    if (sessionId) this.sessionId = sessionId
    if (this.active) {
      this.write()
      return
    }
    this.active = true
    if (!this.since) this.since = this.now()
    this.write()
    this.timer = setInterval(() => void this.beat(), this.opts.beatMs ?? GATE_BEAT_MS)
    this.timer.unref()
    void this.beat()
  }

  /** A new conversation (/clear) or the session ended: the file goes. */
  deactivate(): void {
    this.stop()
    this.since = 0
    this.daemonAt = 0
    this.sessionId = undefined
    this.remove()
  }

  /** Stops refreshing but leaves the file (this server is being stopped; the session goes on without it). */
  stop(): void {
    this.active = false
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  private async beat(): Promise<void> {
    if (!this.active || this.beating) return
    this.beating = true
    try {
      if (await this.opts.ping().catch(() => false)) this.daemonAt = this.now()
    } finally {
      this.beating = false
    }
    if (this.active) this.write()
  }

  private write(): void {
    const file: GateFile = {
      v: GATE_FILE_VERSION,
      claudePid: this.claudePid,
      mcpPid: this.opts.mcpPid,
      since: this.since,
      beat: this.now(),
      daemonAt: this.daemonAt,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    }
    try {
      const dir = gateDir(this.opts.home)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${this.path}.${this.opts.mcpPid}.tmp`
      writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, this.path)
    } catch (e) {
      this.opts.log.warn('cannot write the gate file', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  private remove(): void {
    try {
      rmSync(this.path, { force: true })
    } catch {}
  }

  /** Removes files whose Claude Code process is gone. */
  private sweep(): void {
    try {
      for (const name of readdirSync(gateDir(this.opts.home))) {
        const m = /^(\d+)\.json$/.exec(name)
        if (!m) continue
        const pid = Number(m[1])
        if (pid === this.claudePid) continue
        try {
          process.kill(pid, 0)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ESRCH')
            rmSync(join(gateDir(this.opts.home), name), { force: true })
        }
      }
    } catch {}
  }
}
