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

/** Loopback or a Tailscale address: plain http stays on this machine or inside an encrypted tailnet. */
export function isTrustedHttpHost(hostname: string): boolean {
  const h = bareHost(hostname)
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.ts.net')) return true
  const kind = isIP(h)
  if (kind === 4) {
    const [a, b] = ipv4Parts(h)
    return a === 127 || (a === 100 && b >= 64 && b <= 127)
  }
  if (kind === 6) {
    if (h === '::1') return true
    if (/^fd7a:115c:a1e0:/.test(h)) return true // Tailscale IPv6 range
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)
    return mapped?.[1] ? isTrustedHttpHost(mapped[1]) : false
  }
  return false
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
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)
    return mapped?.[1] ? isPrivateHost(mapped[1]) : false
  }
  return false
}

/** The join command for an invite: plain http to anything but loopback or Tailscale needs --insecure. */
export function joinCommandFor(hubUrl: string, code: string): string {
  let insecure = false
  try {
    const u = new URL(hubUrl)
    insecure = u.protocol === 'http:' && !isTrustedHttpHost(u.hostname)
  } catch {}
  return `officemates join ${hubUrl} ${code}${insecure ? ' --insecure' : ''}`
}
