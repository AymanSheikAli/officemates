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

/**
 * Client address for rate limiting. X-Forwarded-For is only believed when the peer is our own reverse
 * proxy: a loopback peer always, a private-network peer (e.g. the bundled Caddy container) only when the hub
 * runs behind a configured public URL. Even then only the last hop counts, the one that proxy appended.
 */
export function clientIp(req: IncomingMessage, behindProxy: boolean): string {
  const peer = req.socket.remoteAddress ?? 'unknown'
  const trusted = isLoopbackAddress(peer) || (behindProxy && isPrivateAddress(peer))
  if (!trusted) return peer
  const xff = first(req.headers['x-forwarded-for'])
  if (!xff) return peer
  const hops = xff
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return hops[hops.length - 1] ?? peer
}

export function isSecureRequest(req: IncomingMessage): boolean {
  if ((req.socket as TLSSocket).encrypted) return true
  return first(req.headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase() === 'https'
}

/** The origin this request was addressed to (scheme + Host header). */
export function selfOrigin(req: IncomingMessage): string | undefined {
  const host = first(req.headers.host)
  if (!host) return undefined
  return `${isSecureRequest(req) ? 'https' : 'http'}://${host}`.toLowerCase()
}

/** Origin must be present and equal the request's own origin or the configured public URL. */
export function originAllowed(req: IncomingMessage, publicOrigin: string | undefined): boolean {
  const origin = first(req.headers.origin)?.toLowerCase()
  if (!origin || origin === 'null') return false
  return origin === selfOrigin(req) || (publicOrigin !== undefined && origin === publicOrigin)
}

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
