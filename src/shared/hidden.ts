// Characters somebody reading a command would not notice: they are invisible, look like an ordinary space,
// or change the order in which the text is shown. Wherever a person decides about a command, they are
// spelled out.

const RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008], // control codes, without tab and line feed
  [0x000b, 0x001f],
  [0x007f, 0x00a0], // more of them, and the no-break space
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f],
  [0x061c, 0x061c], // direction marks, here and below
  [0x115f, 0x1160], // Hangul fillers
  [0x1680, 0x1680],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x2000, 0x200f], // spaces of other widths, zero-width characters
  [0x2028, 0x202f], // line separators, direction overrides
  [0x205f, 0x206f],
  [0x2800, 0x2800], // empty braille cell
  [0x3000, 0x3000],
  [0x3164, 0x3164],
  [0xd800, 0xdfff], // halves of a character on their own
  [0xfe00, 0xfe0f], // variation selectors
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfffb],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff], // tag characters
]

export type Piece = { text: string } | { hidden: string }

const isHidden = (cp: number): boolean => RANGES.some(([from, to]) => cp >= from && cp <= to)

/** The text in order, with each hidden character on its own, by its code (`U+202E`). */
export function reveal(text: string): Piece[] {
  const out: Piece[] = []
  let plain = ''
  const flush = () => {
    if (plain) out.push({ text: plain })
    plain = ''
  }
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (!isHidden(cp)) {
      plain += ch
      continue
    }
    flush()
    out.push({ hidden: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}` })
  }
  flush()
  return out
}
