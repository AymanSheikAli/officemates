import { describe, expect, it } from 'vitest'
import { lineText, multilineText } from '../../src/shared/protocol'
import { cleanLine, cleanMultiline, cleanText, isCleanText } from '../../src/shared/text'

describe('clean text', () => {
  it('refuses C0/C1 controls and unpaired surrogates, keeps everything else', () => {
    expect(isCleanText('Owns the "Orders" API — ünïcödé € 😀')).toBe(true)
    expect(isCleanText('a\tb')).toBe(false)
    expect(isCleanText('a\tb\nc', true)).toBe(true)
    expect(isCleanText('a\r\nb', true)).toBe(false)
    expect(isCleanText('bell\u0007')).toBe(false)
    expect(isCleanText('del\u007f')).toBe(false)
    expect(isCleanText('c1\u0085')).toBe(false)
    expect(isCleanText('lone \ud800 high')).toBe(false)
    expect(isCleanText('lone \udc00 low')).toBe(false)
    expect(isCleanText('pair 😀 ok')).toBe(true)
    expect(isCleanText('high at the end \ud83d')).toBe(false)
  })

  it('cleans what a machine is about to send', () => {
    expect(cleanText('a\r\nb\rc\x1b[31mred', true)).toBe('a\nb\nc[31mred')
    expect(cleanText('one\ttwo\nthree')).toBe('one two three')
    expect(cleanText('x\ud800y')).toBe('x\ufffdy')
    expect(cleanText('fine')).toBe('fine')
    for (const s of ['a\u0000b', 'c\u0085d', '\udfff', 'e\r\nf']) {
      expect(isCleanText(cleanText(s))).toBe(true)
      expect(isCleanText(cleanText(s, true), true)).toBe(true)
    }
  })

  it('cuts to a length without splitting a surrogate pair', () => {
    expect(cleanLine('ab😀', 3)).toBe('ab')
    expect(cleanLine('ab😀', 4)).toBe('ab😀')
    expect(cleanMultiline('a\r\nb', 10)).toBe('a\nb')
  })

  it('backs the inbound schemas', () => {
    expect(lineText(10).safeParse('ok').success).toBe(true)
    expect(lineText(10).safeParse('no\nnewline').success).toBe(false)
    expect(lineText(3).safeParse('long').success).toBe(false)
    expect(lineText(10, 1).safeParse('').success).toBe(false)
    expect(multilineText(20).safeParse('two\nlines\tok').success).toBe(true)
    expect(multilineText(20).safeParse('esc \u001b').success).toBe(false)
  })
})
