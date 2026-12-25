import { describe, expect, it } from 'vitest'
import { LIMITS } from '../../src/shared/limits'
import { type Block, inline, parseMarkdown, plainText, safeHref } from '../../web/src/chat/markdown'

const types = (src: string) => parseMarkdown(src).map((b) => b.t)

describe('blocks', () => {
  it('reads what agents usually write', () => {
    const src = [
      '## Result',
      '',
      'Two tests failed:',
      '',
      '1. `orders.test.ts`',
      '2. `cart.test.ts`',
      '',
      '```ts',
      'const a = 1',
      '',
      'const b = 2',
      '```',
      '',
      '> as you said',
      '',
      '---',
    ].join('\n')
    expect(types(src)).toEqual(['h', 'p', 'list', 'pre', 'quote', 'hr'])
    expect(parseMarkdown(src)[3]).toEqual({ t: 'pre', lang: 'ts', text: 'const a = 1\n\nconst b = 2' })
  })

  it('starts a list right after a sentence, but not from a year at the start of a line', () => {
    expect(types('Done:\n- one\n- two')).toEqual(['p', 'list'])
    expect(types('It shipped in\n2026. We were late.')).toEqual(['p'])
  })

  it('nests lists and keeps code inside an item', () => {
    const [list] = parseMarkdown('- one\n  - deeper\n- two\n  ```\n  x\n  ```') as [Block & { t: 'list' }]
    expect(list.items).toHaveLength(2)
    expect(list.items[0]?.children.map((b) => b.t)).toEqual(['p', 'list'])
    expect(list.items[1]?.children.map((b) => b.t)).toEqual(['p', 'pre'])
  })

  it('reads task lists and keeps the number a list starts at', () => {
    const [tasks] = parseMarkdown('- [x] done\n- [ ] open') as [Block & { t: 'list' }]
    expect(tasks.items.map((i) => i.checked)).toEqual([true, false])
    const [numbered] = parseMarkdown('3. three\n4. four') as [Block & { t: 'list' }]
    expect(numbered).toMatchObject({ ordered: true, start: 3 })
  })

  it('reads a table, and leaves a line with a pipe alone', () => {
    const [table] = parseMarkdown('| a | b |\n|---|--:|\n| 1 | `x|y` |') as [Block & { t: 'table' }]
    expect(table.t).toBe('table')
    expect(table.align).toEqual(['left', 'right'])
    expect(table.rows[0]?.[1]).toEqual([{ t: 'code', text: 'x|y' }])
    expect(types('a | b is a pipe')).toEqual(['p'])
  })

  it('takes the word off a marked line, also in bold, after a colon or as a point of a list', () => {
    const text = (s: string) => [{ t: 'text', text: s }]
    for (const src of [
      '[DECISION] Use cents',
      '[DECISION]: Use cents',
      '**[DECISION]** Use cents',
      '**[DECISION]:** Use cents',
      '- [DECISION] Use cents',
      '[DECISION]\nUse cents',
    ])
      expect(parseMarkdown(src), src).toEqual([
        { t: 'marked', mark: 'decision', children: text('Use cents') },
      ])
    expect(parseMarkdown('We agreed.\n[TODO] api: add it\n[TODO] web: show it\n\nThanks')).toEqual([
      { t: 'p', children: text('We agreed.') },
      { t: 'marked', mark: 'todo', children: text('api: add it') },
      { t: 'marked', mark: 'todo', children: text('web: show it') },
      { t: 'p', children: text('Thanks') },
    ])
    const [list] = parseMarkdown('- first\n- [STATUS] tests run') as [Block & { t: 'list' }]
    expect(list.items[1]?.children).toEqual([{ t: 'marked', mark: 'status', children: text('tests run') }])
  })

  it('ends a list before a marked line', () => {
    expect(types('- a\n- b\n[DECISION] use a\n[TODO] web: show it')).toEqual(['list', 'marked', 'marked'])
    expect(types('1. a\n2. b\n[RESULT] both pass')).toEqual(['list', 'marked'])
  })

  it('leaves such a word alone inside a sentence, a link, code and a task list', () => {
    expect(types('I left a [TODO] in the file')).toEqual(['p'])
    expect(types('[Status](https://status.example.com)')).toEqual(['p'])
    expect(types('```\n[TODO] x\n```')).toEqual(['pre'])
    expect(types('- [ ] TODO')).toEqual(['list'])
  })

  it('takes the closing signs off a heading, but not the sign of a name', () => {
    const heading = (src: string) => plainText(src)
    expect(heading('## Result ##')).toBe('Result')
    expect(heading('# Learn C#')).toBe('Learn C#')
    expect(heading('# C# and F# #  ')).toBe('C# and F#')
    expect(types('#no heading')).toEqual(['p'])
    expect(types('# ')).toEqual(['p'])
  })

  it('shows an unclosed code block as code to the end', () => {
    expect(parseMarkdown('```\nrm -rf x')).toEqual([{ t: 'pre', lang: '', text: 'rm -rf x' }])
  })
})

describe('inline', () => {
  it('reads emphasis, code and line breaks', () => {
    expect(inline('**bold** and *it* and `a*b`\nnext')).toEqual([
      { t: 'strong', children: [{ t: 'text', text: 'bold' }] },
      { t: 'text', text: ' and ' },
      { t: 'em', children: [{ t: 'text', text: 'it' }] },
      { t: 'text', text: ' and ' },
      { t: 'code', text: 'a*b' },
      { t: 'br' },
      { t: 'text', text: 'next' },
    ])
  })

  it('leaves names, globs and sums alone', () => {
    for (const s of ['my_file_name', '2 * 3 * 4', 'src/**', '__init__.py is here', 'a ~ b', 'x_1 and y_2'])
      expect(plainText(s)).toBe(s)
  })

  it('links web addresses without the punctuation after them', () => {
    const nodes = inline('See https://example.com/a_(b), then go.')
    expect(nodes[1]).toEqual({
      t: 'link',
      href: 'https://example.com/a_(b)',
      children: [{ t: 'text', text: 'https://example.com/a_(b)' }],
    })
  })

  it('never links anything a click could run', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,x',
      'file:///etc/passwd',
      'vbscript:x',
      '//evil.dev',
    ])
      expect(safeHref(bad)).toBeNull()
    expect(inline('[click](javascript:alert)').some((n) => n.t === 'link')).toBe(false)
  })

  it('shows where a link really goes when its label names another site', () => {
    const [link] = inline('[github.com/me](https://evil.dev/x)')
    expect(link).toMatchObject({ t: 'link', href: 'https://evil.dev/x' })
    expect(plainText('[github.com/me](https://evil.dev/x)')).toBe('github.com/me (evil.dev)')
    expect(plainText('[docs.github.com](https://docs.github.com/x)')).toBe('docs.github.com')
  })

  it('keeps the path of a link to a file', () => {
    expect(plainText('[orders.ts](src/orders.ts)')).toBe('orders.ts (src/orders.ts)')
  })
})

describe('hostile input', () => {
  it('stays fast on text built to be slow', () => {
    const n = 16_000
    const inputs = [
      '*'.repeat(n),
      '_a'.repeat(n / 2),
      '['.repeat(n),
      '[a]('.repeat(n / 4),
      '`'.repeat(n),
      '` `` '.repeat(n / 5),
      '> '.repeat(n / 2),
      `${'  '.repeat(200)}- x\n`.repeat(40),
      `${'|'.repeat(n / 2)}\n${'|-'.repeat(n / 4)}`,
      'http://'.repeat(n / 7),
      '**a '.repeat(n / 4),
      '~~a '.repeat(n / 4),
      '1. '.repeat(n / 3),
    ]
    for (const src of inputs) {
      const t = performance.now()
      parseMarkdown(src)
      expect(performance.now() - t, src.slice(0, 12)).toBeLessThan(250)
    }
  })

  it('stays fast on every sign repeated up to the longest message there can be', () => {
    const signs = [...' \t#-*_~`[]()|:>\\<\n\u2028', '1. ', '- ', '[TODO]', 'http://a']
    const slow: string[] = []
    const check = (start: string, sign: string, end: string) => {
      for (const n of [1_000, LIMITS.TEXT_MAX]) {
        const src = start + sign.repeat(n / sign.length) + end
        const t = performance.now()
        parseMarkdown(src)
        if (performance.now() - t < 250) continue
        slow.push(JSON.stringify([start, sign, end, n]))
        return
      }
    }
    for (const sign of signs)
      for (const start of ['', '# a', '- ', '[a](', 'a|b\n-|-\n'])
        for (const end of ['', 'b', ' \nx']) check(start, sign, end)
    expect(slow).toEqual([])
  })

  it('never loses text that is not markup', () => {
    const src = '<img src=x onerror=alert(1)> & "quotes" <b>'
    expect(plainText(src)).toBe(src)
  })
})
