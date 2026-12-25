import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../../web/src/styles/tokens.css', import.meta.url), 'utf8')

/** The colors of one theme by name. */
function theme(name: 'day' | 'night'): Map<string, string> {
  const block = new RegExp(`\\[data-theme="${name}"\\] \\{([^}]*)\\}`).exec(css)?.[1] ?? ''
  return new Map([...block.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1] ?? '', m[2] ?? '']))
}

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [hi = 0, lo = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/** Text color, and every background it is written on. */
const PAIRS: Record<string, readonly string[]> = {
  ink: ['bg', 'side', 'card', 'hover', 'code', 'accent-soft', 'amber-soft', 'bad-soft'],
  muted: ['bg', 'side', 'card', 'hover', 'code', 'amber-soft'],
  accent: ['bg', 'side', 'card', 'hover', 'accent-soft'],
  'amber-text': ['bg', 'side', 'card', 'amber-soft'],
  ok: ['bg', 'card'],
  bad: ['bg', 'card', 'bad-soft'],
  'on-accent': ['accent'],
  'on-amber': ['amber'],
  'on-ok': ['ok'],
  'on-bad': ['bad'],
}

describe.each(['day', 'night'] as const)('%s colors', (name) => {
  const colors = theme(name)

  it('has every color the other theme has', () => {
    expect([...colors.keys()].sort()).toEqual([...theme(name === 'day' ? 'night' : 'day').keys()].sort())
    expect(colors.size).toBeGreaterThan(20)
  })

  it('can be read: at least 4.5 to 1 between text and what is behind it', () => {
    const weak: string[] = []
    for (const [text, backs] of Object.entries(PAIRS))
      for (const back of backs) {
        const c = contrast(colors.get(text) ?? '#000000', colors.get(back) ?? '#000000')
        if (c < 4.5) weak.push(`${text} on ${back}: ${c.toFixed(2)}`)
      }
    expect(weak).toEqual([])
  })
})
