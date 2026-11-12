import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { type ErrorCode, isOfficematesError, OfficematesError } from '../shared/errors'

export const HTTP_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  too_large: 413,
  expired: 410,
  pending: 409,
  revoked: 403,
  paused: 409,
  unavailable: 503,
  timeout: 504,
  internal: 500,
}

export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

export function securityHeaders(hsts: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  }
  if (hsts) headers['Strict-Transport-Security'] = 'max-age=31536000'
  return headers
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

function unmapped(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

export function isLoopbackAddress(ip: string): boolean {
  const v = unmapped(ip)
  return v === '::1' || v.startsWith('127.')
}

export function isPrivateAddress(ip: string): boolean {
  const v = unmapped(ip)
  if (isLoopbackAddress(v)) return true
  if (/^10\./.test(v) || /^192\.168\./.test(v)) return true
  const m = /^172\.(\d+)\./.exec(v)
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true
  return /^f[cd][0-9a-f]{2}:/i.test(v)
}

/** The eight 16-bit groups of an IPv6 address, or undefined when it does not parse. */
function ipv6Groups(ip: string): number[] | undefined {
  const addr = ip.split('%')[0] ?? ''
  const halves = addr.split('::')
  if (halves.length > 2) return undefined
  const part = (s: string | undefined) => (s ? s.split(':') : [])
  const head = part(halves[0])
  const tail = part(halves[1])
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail]
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return undefined
  return groups.map((g) => Number.parseInt(g, 16))
}

/**
 * The key per-address limits count under: an IPv4 address as it is, an IPv6 address by its /64 (one
 * subscriber usually holds a whole /64, so counting single addresses would let it rotate freely).
 */
export function addressKey(ip: string): string {
  const v = unmapped(ip)
  if (!v.includes(':')) return v
  const groups = ipv6Groups(v)
  if (!groups) return v.toLowerCase()
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`
}

/**
 * Whether X-Forwarded-* headers on this request come from our own reverse proxy: a loopback peer always, a
 * private-network peer (e.g. the bundled Caddy container) only when the hub runs behind a configured public
 * URL. Anyone else could write those headers themselves.
 */
export function fromTrustedProxy(req: IncomingMessage, behindProxy: boolean): boolean {
  const peer = req.socket.remoteAddress ?? ''
  return isLoopbackAddress(peer) || (behindProxy && isPrivateAddress(peer))
}

/**
 * Client address for rate limiting. X-Forwarded-For counts only from a trusted proxy (fromTrustedProxy), and
 * then only its last hop, the one that proxy appended.
 */
export function clientIp(req: IncomingMessage, behindProxy: boolean): string {
  const peer = req.socket.remoteAddress ?? 'unknown'
  if (!fromTrustedProxy(req, behindProxy)) return peer
  const xff = first(req.headers['x-forwarded-for'])
  if (!xff) return peer
  const hops = xff
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return hops[hops.length - 1] ?? peer
}

/** TLS on this socket, or X-Forwarded-Proto: https from a trusted proxy (see fromTrustedProxy). */
export function isSecureRequest(req: IncomingMessage, behindProxy = false): boolean {
  if ((req.socket as TLSSocket).encrypted) return true
  if (!fromTrustedProxy(req, behindProxy)) return false
  return first(req.headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase() === 'https'
}

/** The origin this request was addressed to (scheme + Host header). */
export function selfOrigin(req: IncomingMessage, behindProxy = false): string | undefined {
  const host = first(req.headers.host)
  if (!host) return undefined
  return `${isSecureRequest(req, behindProxy) ? 'https' : 'http'}://${host}`.toLowerCase()
}

/** Origin must be present and equal the request's own origin or the configured public URL. */
export function originAllowed(req: IncomingMessage, publicOrigin: string | undefined): boolean {
  const origin = first(req.headers.origin)?.toLowerCase()
  if (!origin || origin === 'null') return false
  return (
    origin === selfOrigin(req, publicOrigin !== undefined) ||
    (publicOrigin !== undefined && origin === publicOrigin)
  )
}

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

/** A bind address only this machine can connect to. */
export function isLoopbackBind(host: string): boolean {
  const h = host.toLowerCase()
  return h === 'localhost' || h === '::1' || h === '[::1]' || LOOPBACK_V4.test(h)
}

/** Hostname of a Host header: lowercased, without port, IPv6 brackets or a trailing dot. */
export function hostnameOf(hostHeader: string): string | undefined {
  let h = hostHeader.trim().toLowerCase()
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end > 1 ? h.slice(1, end) : undefined
  }
  const colon = h.indexOf(':')
  if (colon >= 0) h = h.slice(0, colon)
  h = h.replace(/\.$/, '')
  return h || undefined
}

/**
 * DNS rebinding guard for a hub bound to loopback. A web page on a domain that resolves to 127.0.0.1 talks
 * to the hub as its own origin, so Origin checks pass; the name in the Host header is what gives it away.
 * Accepted: localhost (and *.localhost), loopback addresses, and the public URL's host. Returns undefined
 * when the hub listens on other interfaces (proxies and LAN clients use arbitrary names there).
 */
export function hostAllowlist(
  bindHost: string,
  publicUrl: string | undefined,
): ((hostHeader: string | undefined) => boolean) | undefined {
  if (!isLoopbackBind(bindHost)) return undefined
  const names = new Set(['localhost', '::1'])
  if (publicUrl) {
    const h = hostnameOf(new URL(publicUrl).host)
    if (h) names.add(h)
  }
  return (hostHeader) => {
    // Browsers always send Host (Node answers 400 to an HTTP/1.1 request without one).
    if (hostHeader === undefined) return true
    const name = hostnameOf(hostHeader)
    if (!name) return false
    return names.has(name) || name.endsWith('.localhost') || LOOPBACK_V4.test(name)
  }
}

export const HOST_REFUSED =
  'This hub only answers to localhost. Reached through a proxy or another name? Start it with --public-url.'

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string | string[]> = {},
): void {
  const payload = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

export function sendError(res: ServerResponse, e: unknown): void {
  const err = isOfficematesError(e) ? e : new OfficematesError('internal', 'internal error')
  const headers: Record<string, string> = {}
  const retry = err.details?.retryAfterMs
  if (typeof retry === 'number') headers['Retry-After'] = String(Math.max(1, Math.ceil(retry / 1000)))
  if (err.code === 'too_large') headers.Connection = 'close'
  if (res.headersSent) {
    res.destroy()
    return
  }
  const error: Record<string, unknown> = { code: err.code, message: err.message }
  if (typeof retry === 'number') error.retryAfterMs = Math.ceil(retry)
  sendJson(res, HTTP_STATUS[err.code], { error }, headers)
}

/** Reads a JSON body up to `limit` bytes. An empty body reads as {}. */
export async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const declared = Number(first(req.headers['content-length']))
  if (Number.isFinite(declared) && declared > limit) {
    throw new OfficematesError('too_large', `request body is limited to ${limit} bytes`)
  }
  const body = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    req.on('data', (chunk: Buffer) => {
      if (failed) return
      size += chunk.length
      if (size > limit) {
        failed = true
        reject(new OfficematesError('too_large', `request body is limited to ${limit} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks))
    })
    req.on('error', (e) => {
      if (!failed) reject(e)
    })
    req.on('close', () => {
      // Client went away mid-body: settle instead of leaving the handler hanging.
      if (!failed && !req.complete) {
        failed = true
        reject(new OfficematesError('bad_request', 'request aborted'))
      }
    })
  })
  if (body.length === 0) return {}
  const type = first(req.headers['content-type'])?.toLowerCase() ?? ''
  if (!type.startsWith('application/json'))
    throw new OfficematesError('bad_request', 'expected application/json')
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new OfficematesError('bad_request', 'invalid JSON')
  }
}
