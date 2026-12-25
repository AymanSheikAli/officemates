import { describe, expect, it } from 'vitest'
import { reveal } from '../../src/shared/hidden'

const codes = (text: string) => reveal(text).flatMap((p) => ('hidden' in p ? [p.hidden] : []))
const shown = (text: string) =>
  reveal(text)
    .map((p) => ('text' in p ? p.text : `<${p.hidden}>`))
    .join('')

describe('reveal', () => {
  it('leaves ordinary text alone, in any language', () => {
    for (const text of ['', 'rm -rf ./build\n\tnext', 'Grüße, 東京, سلام', '🙂 done', 'a'.repeat(5000)])
      expect(reveal(text)).toEqual(text ? [{ text }] : [])
  })

  it('spells out what a reader would not see', () => {
    expect(shown('echo\u202Etxt')).toBe('echo<U+202E>txt')
    expect(shown('a\u200Bb\u00A0c')).toBe('a<U+200B>b<U+00A0>c')
    expect(shown('\u001B[2K')).toBe('<U+001B>[2K')
    expect(shown('x\u{E0041}')).toBe('x<U+E0041>')
    expect(codes('\uFEFF\u2066\u3164\u2800')).toEqual(['U+FEFF', 'U+2066', 'U+3164', 'U+2800'])
  })

  it('shows half of a character on its own', () => {
    expect(codes('a\uD83Db')).toEqual(['U+D83D'])
  })

  it('keeps everything, in order', () => {
    const text = 'one\u200Btwo\u202Ethree\u0000'
    const back = reveal(text)
      .map((p) => ('text' in p ? p.text : String.fromCodePoint(Number.parseInt(p.hidden.slice(2), 16))))
      .join('')
    expect(back).toBe(text)
  })
})
