import { Transform, type TransformCallback } from 'node:stream'
import type { Vendor } from '../shared/protocol'

// The MCP client identifies itself in its first message: `initialize.params.clientInfo` on the 2025
// handshake, `_meta['io.modelcontextprotocol/clientInfo']` on every 2026-07-28 request (including the
// opening server/discover). We register with the daemon right away, before any tool call, so we read it
// off the wire as it passes through to the SDK's transport.

export interface ClientInfo {
  name: string
  version?: string
}

const SNIFF_MAX_BYTES = 256 * 1024
const SNIFF_MAX_LINES = 8

export function clientInfoFromMessage(msg: unknown): ClientInfo | undefined {
  if (typeof msg !== 'object' || msg === null) return undefined
  const params = (msg as { params?: unknown }).params
  if (typeof params !== 'object' || params === null) return undefined
  const p = params as { clientInfo?: unknown; _meta?: Record<string, unknown> }
  const raw = p.clientInfo ?? p._meta?.['io.modelcontextprotocol/clientInfo']
  if (typeof raw !== 'object' || raw === null) return undefined
  const { name, version } = raw as { name?: unknown; version?: unknown }
  if (typeof name !== 'string' || !name) return undefined
  return {
    name: name.slice(0, 100),
    ...(typeof version === 'string' ? { version: version.slice(0, 40) } : {}),
  }
}

/** Passes stdin through unchanged and resolves `info` with the first clientInfo it sees. */
export class ClientInfoSniffer extends Transform {
  readonly info: Promise<ClientInfo | undefined>
  private resolveInfo!: (v: ClientInfo | undefined) => void
  private buffer = ''
  private seenBytes = 0
  private seenLines = 0
  private done = false

  constructor() {
    super()
    this.info = new Promise((resolve) => {
      this.resolveInfo = resolve
    })
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (!this.done) this.inspect(chunk)
    cb(null, chunk)
  }

  override _flush(cb: TransformCallback): void {
    this.finish(undefined)
    cb()
  }

  private inspect(chunk: Buffer): void {
    this.seenBytes += chunk.length
    this.buffer += chunk.toString('utf8')
    let nl = this.buffer.indexOf('\n')
    while (nl >= 0 && !this.done) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line) {
        this.seenLines++
        try {
          const info = clientInfoFromMessage(JSON.parse(line))
          if (info) this.finish(info)
        } catch {}
      }
      nl = this.buffer.indexOf('\n')
    }
    if (!this.done && (this.seenBytes > SNIFF_MAX_BYTES || this.seenLines >= SNIFF_MAX_LINES)) {
      this.finish(undefined)
    }
  }

  private finish(info: ClientInfo | undefined): void {
    if (this.done) return
    this.done = true
    this.buffer = ''
    this.resolveInfo(info)
  }
}

const VENDORS: readonly Vendor[] = ['claude-code', 'codex', 'gemini', 'opencode', 'cursor', 'other']

/** clientInfo first (claude-code, codex-mcp-client, gemini-cli-mcp-client, ...), then env hints. */
export function detectVendor(info: ClientInfo | undefined, env: NodeJS.ProcessEnv = process.env): Vendor {
  const name = info?.name.toLowerCase() ?? ''
  if (name === 'claude-code' || name.startsWith('claude')) return 'claude-code'
  if (name.includes('codex')) return 'codex'
  if (name.includes('gemini')) return 'gemini'
  if (name.includes('opencode')) return 'opencode'
  if (name.includes('cursor')) return 'cursor'
  const hinted = env.OFFICEMATES_VENDOR
  if (hinted && (VENDORS as readonly string[]).includes(hinted)) return hinted as Vendor
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_SESSION_ID) return 'claude-code'
  if (env.CURSOR_VERSION) return 'cursor'
  if (env.GEMINI_SESSION_ID || env.GEMINI_CLI) return 'gemini'
  return 'other'
}
