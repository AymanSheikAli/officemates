import { isIP } from 'node:net'

// Where plain http:// to a hub is acceptable. A hub on plain http can be impersonated or tampered with by
// anyone on the path, so only loopback and Tailscale (WireGuard-encrypted, authenticated peers) count as
// safe; a LAN (RFC 1918, link-local, mDNS .local names that any device can answer) needs an explicit
// --insecure.

function ipv4Parts(ip: string): [number, number] {
  const [a = -1, b = -1] = ip.split('.').map(Number)
  return [a, b]
}

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '')
}

const MAPPED_V4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/

/** This machine only: localhost, *.localhost, 127.0.0.0/8 and ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const h = bareHost(hostname)
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  const kind = isIP(h)
  if (kind === 4) return ipv4Parts(h)[0] === 127
  if (kind === 6) {
    if (h === '::1') return true
    const mapped = MAPPED_V4.exec(h)
    return mapped?.[1] ? isLoopbackHost(mapped[1]) : false
  }
  return false
}

/** A Tailscale address or name: 100.64.0.0/10, fd7a:115c:a1e0::/48 or *.ts.net. */
export function isTailscaleHost(hostname: string): boolean {
  const h = bareHost(hostname)
  if (h.endsWith('.ts.net')) return true
  const kind = isIP(h)
  if (kind === 4) {
    const [a, b] = ipv4Parts(h)
    return a === 100 && b >= 64 && b <= 127
  }
  if (kind === 6) {
    if (/^fd7a:115c:a1e0:/.test(h)) return true
    const mapped = MAPPED_V4.exec(h)
    return mapped?.[1] ? isTailscaleHost(mapped[1]) : false
  }
  return false
}

/** Loopback or a Tailscale address: plain http stays on this machine or inside an encrypted tailnet. */
export function isTrustedHttpHost(hostname: string): boolean {
  return isLoopbackHost(hostname) || isTailscaleHost(hostname)
}

/** Hosts on a private network (loopback, RFC 1918, CGNAT/Tailscale, link-local, mDNS). Not necessarily safe. */
export function isPrivateHost(hostname: string): boolean {
  const h = bareHost(hostname)
  if (isTrustedHttpHost(h)) return true
  if (h.endsWith('.local')) return true
  const kind = isIP(h)
  if (kind === 4) {
    const [a, b] = ipv4Parts(h)
    return (
      a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
    )
  }
  if (kind === 6) {
    if (/^f[cd][0-9a-f]{2}:/.test(h)) return true // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(h)) return true // fe80::/10 link local
    const mapped = MAPPED_V4.exec(h)
    return mapped?.[1] ? isPrivateHost(mapped[1]) : false
  }
  return false
}

/** Plain http to an address that is neither loopback nor Tailscale: `join` refuses it without --insecure. */
export function needsInsecureJoin(hubUrl: string): boolean {
  try {
    const u = new URL(hubUrl)
    return u.protocol === 'http:' && !isTrustedHttpHost(u.hostname)
  } catch {
    return false
  }
}

/**
 * The join command for an invite. It never adds --insecure: whoever joins over plain http to an address
 * others can read decides that on their own machine, after `join` explains the risk.
 */
export function joinCommandFor(hubUrl: string, code: string): string {
  return `officemates join ${hubUrl} ${code}`
}

export type HubExposure = { ok: true } | { ok: false; reason: string }

/**
 * Whether a hub with this bind address and public URL keeps its sign-in links, session cookies and
 * messages off plain http that other people can read. A loopback bind stays on this machine. Any other
 * bind needs an https public URL, or a Tailscale address or name (Tailscale encrypts the traffic).
 */
export function hubExposure(bindHost: string, publicUrl?: string): HubExposure {
  const loopbackBind = isLoopbackHost(bindHost)
  if (publicUrl !== undefined) {
    const u = new URL(publicUrl)
    if (u.protocol === 'https:' || isTailscaleHost(u.hostname)) return { ok: true }
    if (loopbackBind && isLoopbackHost(u.hostname)) return { ok: true }
    return { ok: false, reason: `the public URL ${u.origin} is plain http` }
  }
  if (loopbackBind || isTailscaleHost(bindHost)) return { ok: true }
  return { ok: false, reason: `--host ${bindHost} lets other computers reach the office over plain http` }
}

/** The refusal for hubExposure, naming the ways out. */
export function insecureExposureMessage(reason: string): string {
  return (
    `The office will not start: ${reason}, so others on the network could read sign-in links and session ` +
    'cookies. Give it an https --public-url (for example behind Caddy), bind a Tailscale address, or keep ' +
    'the default --host 127.0.0.1. To run it this way anyway, add --insecure.'
  )
}
