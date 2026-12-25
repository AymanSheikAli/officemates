// Repeatable randomness and ids, so a simulated office looks the same on every run.

export type Rand = () => number

export const B32 = '0123456789abcdefghjkmnpqrstvwxyz'
export const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
export const HEX = '0123456789abcdef'

export function mulberry(seed: number): Rand {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function pick(rnd: Rand, alphabet: string, n: number): string {
  let s = ''
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(rnd() * alphabet.length)]
  return s
}

export function ulidAt(ms: number, rnd: Rand): string {
  let t = Math.floor(ms)
  let time = ''
  for (let i = 0; i < 10; i++) {
    time = B32[t % 32] + time
    t = Math.floor(t / 32)
  }
  return time + pick(rnd, B32, 16)
}

export function fingerprint(rnd: Rand): string {
  return pick(rnd, B32, 16).replace(/(.{4})(?=.)/g, '$1-')
}
