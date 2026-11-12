import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { OfficematesError } from '../shared/errors'
import { DEFAULTS } from '../shared/limits'
import { createLogger, type Logger } from '../shared/log'
import { WS_PATHS } from '../shared/protocol'
import { VERSION } from '../shared/version'
import type { IssuedInvite } from './admin'
import { HubCore } from './core'
import { HubDb } from './db'
import { DeviceSockets } from './device-ws'
import { clientIp, HOST_REFUSED, hostAllowlist, originAllowed, securityHeaders, sendJson } from './http'
import { initHub } from './identity'
import { createRequestHandler } from './routes'
import { defaultWebDir, StaticFiles } from './static'
import { UiSockets } from './ui-ws'

export interface StartHubOptions {
  /** Default 7777; 0 picks a free port. */
  port?: number
  /** Default 127.0.0.1; use 0.0.0.0 to expose. */
  host?: string
  dataDir: string
  /** External URL (behind a proxy or TLS terminator). Used for Origin checks, HSTS and join commands. */
  publicUrl?: string
  name?: string
  demo?: boolean
  logger?: Logger
  /** Built UI directory; defaults to dist/web of this package. */
  webDir?: string
}

export interface HubHandle {
  /** Local base URL the hub listens on. */
  url: string
  port: number
  hubId: string
  hubPublicKey: string
  /** Set only when this run created the admin token (first run). Print it once, never log it. */
  adminToken?: string
  createInvite(opts?: { autoApprove?: boolean; ttlMs?: number }): IssuedInvite
  approveDevice(deviceId: string): void
  revokeDevice(deviceId: string): void
  /** `<base>/login#t=<token>`: the token travels in the fragment so proxies never log it. */
  operatorLoginUrl(token?: string): string
  close(): Promise<void>
  /** Internal hub state (HubCore), exposed for tests and the demo. */
  core: unknown
}

const TICK_MS = 5_000

function hostForUrl(host: string): string {
  if (host === '0.0.0.0' || host === '::' || host === '') return '127.0.0.1'
  return host.includes(':') ? `[${host}]` : host
}

function isLoopbackOrAny(host: string): boolean {
  return ['127.0.0.1', '0.0.0.0', '::', '::1', 'localhost', ''].includes(host)
}

function rejectUpgrade(socket: Duplex, status: number, text: string, headers: Record<string, string>): void {
  const body = `${text}\n`
  const lines = [
    `HTTP/1.1 ${status} ${text}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
  ]
  socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`)
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (e: NodeJS.ErrnoException) => {
      server.off('listening', onListening)
      if (e.code === 'EADDRINUSE')
        reject(new OfficematesError('unavailable', `port ${port} is already in use`))
      else reject(e)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve((server.address() as AddressInfo).port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

export async function startHub(opts: StartHubOptions): Promise<HubHandle> {
  const log = opts.logger ?? createLogger('hub')
  const host = opts.host ?? DEFAULTS.HUB_HOST
  const publicUrl = opts.publicUrl ? new URL(opts.publicUrl).toString().replace(/\/+$/, '') : undefined
  const publicOrigin = publicUrl ? new URL(publicUrl).origin.toLowerCase() : undefined
  const db = HubDb.open(opts.dataDir, { create: true })
  let server: Server | undefined
  let uiSockets: UiSockets | undefined
  try {
    const now = Date.now()
    const { identity, adminToken } = initHub(db, opts.name === undefined ? { now } : { name: opts.name, now })
    // Nobody is connected yet, whatever the last run left behind.
    db.setAllAgentsOffline(now)
    const core = new HubCore({
      db,
      identity,
      logger: log,
      version: VERSION,
      demo: opts.demo ?? false,
    })
    const statics = new StaticFiles(opts.webDir ?? defaultWebDir())
    const deviceSockets = new DeviceSockets(core)
    const uiClients = new UiSockets(core)
    uiSockets = uiClients
    const upgradeHeaders = securityHeaders(publicOrigin?.startsWith('https:') ?? false)

    const handler = createRequestHandler({ core, statics, ...(publicUrl ? { publicUrl } : {}) })
    const hostOk = hostAllowlist(host, publicUrl)
    server = createServer((req, res) => {
      if (hostOk && !hostOk(req.headers.host)) {
        sendJson(res, 403, { error: { code: 'forbidden', message: HOST_REFUSED } }, upgradeHeaders)
        return
      }
      handler(req, res)
    })
    server.headersTimeout = 20_000
    server.requestTimeout = 60_000
    server.on('upgrade', (req, socket, head) => {
      // Before anything else: an oversized or broken handshake must not surface as an unhandled error.
      socket.on('error', () => socket.destroy())
      try {
        if (hostOk && !hostOk(req.headers.host))
          return rejectUpgrade(socket, 403, 'Forbidden', upgradeHeaders)
        const path = new URL(req.url ?? '/', 'http://hub.invalid').pathname
        if (path === WS_PATHS.device) {
          // Machines are not browsers. A web page must not open device sockets: each one would hold an
          // unauthenticated slot until the challenge times out.
          if (req.headers.origin !== undefined) return rejectUpgrade(socket, 403, 'Forbidden', upgradeHeaders)
          const outcome = deviceSockets.handleUpgrade(
            req,
            socket,
            head,
            clientIp(req, publicOrigin !== undefined),
          )
          if (outcome === 'busy') rejectUpgrade(socket, 503, 'Service Unavailable', upgradeHeaders)
          if (outcome === 'rate_limited')
            rejectUpgrade(socket, 429, 'Too Many Requests', { ...upgradeHeaders, 'Retry-After': '30' })
          return
        }
        if (path === WS_PATHS.ui) {
          // Cross-site WebSocket hijacking guard: Origin first, then the session cookie.
          if (!originAllowed(req, publicOrigin))
            return rejectUpgrade(socket, 403, 'Forbidden', upgradeHeaders)
          const session = core.auth.session(req.headers.cookie)
          if (!session) return rejectUpgrade(socket, 401, 'Unauthorized', upgradeHeaders)
          uiClients.handleUpgrade(req, socket, head, session.idHash)
          return
        }
        rejectUpgrade(socket, 404, 'Not Found', upgradeHeaders)
      } catch (e) {
        log.error('upgrade failed', { error: e instanceof Error ? e.message : String(e) })
        rejectUpgrade(socket, 500, 'Internal Server Error', upgradeHeaders)
      }
    })
    server.on('clientError', (_e, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      else socket.destroy()
    })

    const port = await listen(server, opts.port ?? DEFAULTS.HUB_PORT, host)
    const url = `http://${hostForUrl(host)}:${port}`
    core.audit('hub', 'hub.start', null, { version: VERSION, port, demo: core.demo })
    log.info('hub listening', { url, hubId: identity.id, demo: core.demo })
    // The audit chain is verified in the background, a slice per event-loop turn.
    core.auditChain.checkpoint(identity.id, identity.privateKey)
    core.auditChain.catchUp()

    const ticker = setInterval(() => core.tick(), TICK_MS)
    ticker.unref()

    const loginBase = publicUrl ?? (isLoopbackOrAny(host) ? `http://localhost:${port}` : url)
    const httpServer = server
    let closing: Promise<void> | undefined
    const close = (): Promise<void> => {
      closing ??= (async () => {
        clearInterval(ticker)
        try {
          core.anonAudit.flush(Date.now(), true)
        } catch {}
        core.closed = true
        uiClients.closeAll()
        deviceSockets.closeAll()
        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve())
          httpServer.closeAllConnections()
        })
        db.close()
        log.info('hub stopped')
      })()
      return closing
    }

    const handle: HubHandle = {
      url,
      port,
      hubId: identity.id,
      hubPublicKey: identity.publicKey,
      createInvite: (o = {}) => core.directory.createInvite(o, 'cli'),
      approveDevice: (deviceId) => {
        core.directory.approve(deviceId, 'cli')
      },
      revokeDevice: (deviceId) => {
        core.directory.revoke(deviceId, 'cli')
      },
      operatorLoginUrl: (token) => {
        const t = token ?? adminToken
        return t ? `${loginBase}/login#t=${encodeURIComponent(t)}` : `${loginBase}/login`
      },
      close,
      core,
    }
    if (adminToken) handle.adminToken = adminToken
    return handle
  } catch (e) {
    uiSockets?.closeAll()
    server?.close()
    db.close()
    throw e
  }
}
