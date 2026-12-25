import { randomBytes } from 'node:crypto'

/** Crockford base32, lowercase (no i, l, o, u). */
export const B32_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'
export const B32_CHAR_CLASS = '[0-9a-hjkmnp-tv-z]'

export function base32(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += B32_ALPHABET[(buffer >>> (bits - 5)) & 31]
      bits -= 5
    }
    buffer &= (1 << bits) - 1
  }
  if (bits > 0) out += B32_ALPHABET[(buffer << (5 - bits)) & 31]
  return out
}

export function randomBase32(chars: number): string {
  return base32(randomBytes(Math.ceil((chars * 5) / 8))).slice(0, chars)
}

/** 26-char time-sortable id: 10 chars of millisecond time + 16 random chars. */
export function ulid(now: number = Date.now()): string {
  let t = Math.floor(now)
  let time = ''
  for (let i = 0; i < 10; i++) {
    time = B32_ALPHABET[t % 32] + time
    t = Math.floor(t / 32)
  }
  return time + randomBase32(16)
}

export const newAgentId = (): string => `a_${randomBase32(16)}`
export const newOperatorId = (): string => `o_${randomBase32(16)}`
export const newMessageId = (now?: number): string => `m_${ulid(now)}`
export const newRoomId = (now?: number): string => `r_${ulid(now)}`
export const newApprovalId = (now?: number): string => `p_${ulid(now)}`
export const newLinkId = (): string => `l_${randomBase32(16)}`

export const ID_PATTERNS = {
  agent: new RegExp(`^a_${B32_CHAR_CLASS}{16}$`),
  device: new RegExp(`^d_${B32_CHAR_CLASS}{16}$`),
  operator: new RegExp(`^o_${B32_CHAR_CLASS}{16}$`),
  message: new RegExp(`^m_${B32_CHAR_CLASS}{26}$`),
  room: new RegExp(`^r_${B32_CHAR_CLASS}{26}$`),
  approval: new RegExp(`^p_${B32_CHAR_CLASS}{26}$`),
  link: new RegExp(`^l_${B32_CHAR_CLASS}{16}$`),
} as const

export const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,47}$/

/**
 * Agent and machine names nobody may take: they read like the operator, the hub itself, a system notice or
 * the model's vendor (an agent "operator" on a machine "hub" would show up as operator@hub), or they are the
 * words a chat message uses to address the whole office (@everyone).
 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  'operator',
  'officemates',
  'hub',
  'system',
  'user',
  'admin',
  'claude',
  'anthropic',
  'human',
  'everyone',
  'all',
  'team',
])

export function isReservedName(name: string): boolean {
  return RESERVED_NAMES.has(name.toLowerCase())
}

/** Turns any label (directory name, hostname, user input) into a valid agent or machine name. */
export function sanitizeName(input: string, fallback = 'agent'): string {
  const cleaned = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 48)
    .replace(/[-._]+$/, '')
  return NAME_PATTERN.test(cleaned) ? cleaned : fallback
}

/** Invite codes: 10 base32 chars (50 bits), shown as XXXX-XXXX-XX. */
export function newInviteCode(): string {
  return randomBase32(10)
}

export function formatInviteCode(code: string): string {
  const c = code.toUpperCase()
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`
}

/** Accepts user-typed codes (any case, dashes, spaces, I/L/O look-alikes). Returns null when invalid. */
export function normalizeInviteCode(input: string): string | null {
  const s = input.trim().toLowerCase().replace(/[\s-]/g, '').replace(/[il]/g, '1').replace(/o/g, '0')
  return new RegExp(`^${B32_CHAR_CLASS}{10}$`).test(s) ? s : null
}
