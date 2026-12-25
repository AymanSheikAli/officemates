// The part of Markdown that agents write in chat, parsed into a small tree. Nothing here makes HTML: the
// view turns the tree into elements, so text from an agent can never become markup. Unknown syntax stays
// visible as it was written. Every pass is linear in the length of the text.

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'code'; text: string }
  | { t: 'strong' | 'em' | 'del'; children: Inline[] }
  | { t: 'link'; href: string; children: Inline[] }
  | { t: 'br' }

export type ListItem = { checked: boolean | null; children: Block[] }

/** Agents start the lines that matter with one of these, as in "[DECISION] Amounts are in cents". */
export const MARKS = { decision: 'Decision', todo: 'To do', status: 'Status', result: 'Result' } as const
export type Mark = keyof typeof MARKS

export type Block =
  | { t: 'p'; children: Inline[] }
  | { t: 'marked'; mark: Mark; children: Inline[] }
  | { t: 'h'; level: 1 | 2 | 3; children: Inline[] }
  | { t: 'pre'; lang: string; text: string }
  | { t: 'quote'; children: Block[] }
  | { t: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { t: 'table'; head: Inline[][]; align: ('left' | 'right' | 'center')[]; rows: Inline[][][] }
  | { t: 'hr' }

const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^`]*)$/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const BULLET = /^( *)([-*+•])[ \t]+(.*)$/
const NUMBER = /^( *)(\d{1,9})[.)][ \t]+(.*)$/
const QUOTE = /^ {0,3}> ?(.*)$/
/** Also as the first item of a list and in bold. "[Status](https://…)" is a link. */
const MARKED = /^ {0,3}(?:[-*+•][ \t]+)?(\*\*)?\[(DECISION|TODO|STATUS|RESULT)\](?!\():?\1:?[ \t]*(.*)$/i
const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/
/** Nesting deeper than this is shown as plain text: nobody writes it, and it keeps the recursion shallow. */
const DEPTH_MAX = 6

const blank = (line: string): boolean => /^\s*$/.test(line)
const indentOf = (line: string): number => /^ */.exec(line)?.[0].length ?? 0

export function parseMarkdown(source: string): Block[] {
  return blocks(source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), 0)
}

function blocks(lines: readonly string[], depth: number): Block[] {
  const out: Block[] = []
  let para: string[] = []
  let mark: Mark | null = null
  const flush = () => {
    const children = inline(para.join('\n').trim())
    if (mark) out.push({ t: 'marked', mark, children })
    else if (para.length > 0) out.push({ t: 'p', children })
    para = []
    mark = null
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    if (blank(line)) {
      flush()
      i++
      continue
    }
    const marked = MARKED.exec(line)
    if (marked) {
      flush()
      mark = (marked[2] as string).toLowerCase() as Mark
      para = [marked[3] as string]
      i++
      continue
    }
    const fence = FENCE.exec(line)
    if (fence) {
      flush()
      const block = fenced(lines, i, fence)
      out.push(block.node)
      i = block.next
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      flush()
      const level = Math.min(3, (heading[1] as string).length) as 1 | 2 | 3
      out.push({ t: 'h', level, children: inline(withoutClosing(heading[2] as string)) })
      i++
      continue
    }
    if (RULE.test(line)) {
      flush()
      out.push({ t: 'hr' })
      i++
      continue
    }
    if (depth < DEPTH_MAX && QUOTE.test(line)) {
      flush()
      const inner: string[] = []
      while (i < lines.length) {
        const m = QUOTE.exec(lines[i] as string)
        if (!m) break
        inner.push(m[1] as string)
        i++
      }
      out.push({ t: 'quote', children: blocks(inner, depth + 1) })
      continue
    }
    if (depth < DEPTH_MAX && (BULLET.test(line) || startsNumbers(line, para.length > 0))) {
      flush()
      const block = list(lines, i, depth)
      out.push(block.node)
      i = block.next
      continue
    }
    if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '') && (lines[i + 1] as string).includes('-')) {
      const block = table(lines, i)
      if (block) {
        flush()
        out.push(block.node)
        i = block.next
        continue
      }
    }
    para.push(line)
    i++
  }
  flush()
  return out
}

/** "## Title ##" is "Title", and "# Learn C#" keeps its sign. */
function withoutClosing(heading: string): string {
  const text = heading.trimEnd()
  let end = text.length
  while (text[end - 1] === '#') end--
  return end < text.length && (end === 0 || /\s/.test(text[end - 1] as string))
    ? text.slice(0, end).trimEnd()
    : text
}

/** A number only interrupts a paragraph as "1.": "in\n2026. We" is a sentence, not a list. */
function startsNumbers(line: string, inParagraph: boolean): boolean {
  const m = NUMBER.exec(line)
  return !!m && (!inParagraph || m[2] === '1')
}

function fenced(lines: readonly string[], at: number, open: RegExpExecArray): { node: Block; next: number } {
  const indent = (open[1] as string).length
  const mark = open[2] as string
  const lang = (open[3] as string).trim().split(/\s+/)[0] ?? ''
  const body: string[] = []
  let i = at + 1
  for (; i < lines.length; i++) {
    const line = lines[i] as string
    const bare = line.trim()
    if (
      bare.length >= mark.length &&
      indentOf(line) < 4 &&
      bare === (mark[0] as string).repeat(bare.length)
    ) {
      i++
      break
    }
    body.push(line.slice(Math.min(indent, indentOf(line))))
  }
  return { node: { t: 'pre', lang: lang.slice(0, 30), text: body.join('\n') }, next: i }
}

function marker(
  line: string,
): { indent: number; width: number; ordered: boolean; n: number; rest: string } | null {
  const b = BULLET.exec(line)
  if (b) {
    const rest = b[3] as string
    return { indent: (b[1] as string).length, width: line.length - rest.length, ordered: false, n: 1, rest }
  }
  const n = NUMBER.exec(line)
  if (!n) return null
  const rest = n[3] as string
  return {
    indent: (n[1] as string).length,
    width: line.length - rest.length,
    ordered: true,
    n: Number(n[2]),
    rest,
  }
}

function list(lines: readonly string[], at: number, depth: number): { node: Block; next: number } {
  const first = marker(lines[at] as string) as NonNullable<ReturnType<typeof marker>>
  const items: ListItem[] = []
  let i = at
  while (i < lines.length) {
    const m = marker(lines[i] as string)
    if (!m || m.ordered !== first.ordered || m.indent > first.indent + 1 || m.indent < first.indent) break
    if (RULE.test(lines[i] as string)) break
    const body = [m.rest]
    i++
    while (i < lines.length) {
      const line = lines[i] as string
      if (blank(line)) {
        // A blank line belongs to the item only when what follows is indented under it.
        const next = lines[i + 1]
        if (next === undefined || blank(next) || indentOf(next) <= first.indent + 1) break
        body.push('')
        i++
        continue
      }
      const nested = marker(line)
      if (nested && nested.indent <= first.indent + 1) break
      if (!nested && indentOf(line) <= first.indent && startsBlock(line)) break
      body.push(line.slice(Math.min(m.width, indentOf(line))))
      i++
    }
    const task = /^\[([ xX])\] +(.*)$/.exec(body[0] as string)
    if (task) body[0] = task[2] as string
    items.push({ checked: task ? task[1] !== ' ' : null, children: blocks(body, depth + 1) })
    // One blank line between two items does not end the list.
    if (blank(lines[i] ?? 'x')) {
      const next = marker(lines[i + 1] ?? '')
      if (next && next.ordered === first.ordered && Math.abs(next.indent - first.indent) <= 1) i++
    }
  }
  return { node: { t: 'list', ordered: first.ordered, start: first.n, items }, next: i }
}

function startsBlock(line: string): boolean {
  return [FENCE, HEADING, RULE, QUOTE, MARKED].some((start) => start.test(line))
}

function cells(line: string): string[] {
  const text = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const out: string[] = []
  let cell = ''
  let code = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (ch === '\\' && text[i + 1] === '|') {
      cell += '|'
      i++
    } else if (ch === '|' && !code) {
      out.push(cell.trim())
      cell = ''
    } else {
      if (ch === '`') code = !code
      cell += ch
    }
  }
  out.push(cell.trim())
  return out
}

function table(lines: readonly string[], at: number): { node: Block; next: number } | null {
  const head = cells(lines[at] as string)
  const rule = cells(lines[at + 1] as string)
  if (head.length !== rule.length || head.length < 2) return null
  const align = rule.map((c) =>
    c.endsWith(':') ? (c.startsWith(':') ? ('center' as const) : ('right' as const)) : ('left' as const),
  )
  const rows: Inline[][][] = []
  let i = at + 2
  for (; i < lines.length; i++) {
    const line = lines[i] as string
    if (blank(line) || !line.includes('|')) break
    const row = cells(line)
    rows.push(head.map((_, k) => inline(row[k] ?? '')))
  }
  return { node: { t: 'table', head: head.map((c) => inline(c)), align, rows }, next: i }
}

// ---------- inline ----------

const URL_START = /^https?:\/\/[^\s<>"'`]+/i
const LINK =
  /^\[((?:[^[\]\\]|\\.|\[[^[\]]*\]){1,500})\]\(\s*<?([^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"]*")?\s*\)/

/** Only addresses a click can safely follow. Everything else stays text. */
export function safeHref(raw: string): string | null {
  const s = raw.trim()
  if (!/^(?:https?:\/\/|mailto:)/i.test(s)) return null
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:' ? u.href : null
  } catch {
    return null
  }
}

export function inline(text: string): Inline[] {
  return parseInline(text, 0)
}

function parseInline(text: string, depth: number): Inline[] {
  const out: Inline[] = []
  const unclosed: Unclosed = {}
  let plain = ''
  const flush = () => {
    if (plain) out.push({ t: 'text', text: plain })
    plain = ''
  }
  const push = (node: Inline) => {
    flush()
    out.push(node)
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i] as string
    if (ch === '\n') {
      plain = plain.replace(/ +$/, '')
      push({ t: 'br' })
      i++
      continue
    }
    if (ch === '\\' && /[\\`*_~[\]()#+\-.!|>{}]/.test(text[i + 1] ?? '')) {
      plain += text[i + 1]
      i += 2
      continue
    }
    if (ch === '`') {
      const run = /^`+/.exec(text.slice(i, i + 40))?.[0] ?? '`'
      const end = closingRun(text, i + run.length, run.length)
      if (end > 0) {
        const body = text.slice(i + run.length, end).replace(/\n/g, ' ')
        push({ t: 'code', text: /^ .*[^ ].* $/.test(body) ? body.slice(1, -1) : body })
        i = end + run.length
      } else {
        plain += run
        i += run.length
      }
      continue
    }
    if (depth < DEPTH_MAX && (ch === '*' || ch === '_' || ch === '~')) {
      const span = emphasis(text, i, unclosed)
      if (span) {
        push({ t: span.t, children: parseInline(span.body, depth + 1) })
        i = span.next
        continue
      }
    }
    if (ch === '[' && depth < DEPTH_MAX) {
      const m = LINK.exec(text.slice(i, i + 2_600))
      if (m) {
        const label = m[1] as string
        const href = safeHref(m[2] as string)
        if (href) push({ t: 'link', href, children: linkLabel(label, href, depth) })
        else {
          // A path like [orders.ts](src/orders.ts) goes nowhere from a browser: show the words and the path.
          plain += label === m[2] ? label : `${label} (${m[2]})`
        }
        i += m[0].length
        continue
      }
    }
    if ((ch === 'h' || ch === 'H') && !/[\w/]$/.test(plain)) {
      const m = URL_START.exec(text.slice(i, i + 2_100))
      if (m) {
        const raw = trimUrl(m[0])
        const href = safeHref(raw)
        if (href) {
          push({ t: 'link', href, children: [{ t: 'text', text: raw }] })
          i += raw.length
          continue
        }
      }
    }
    plain += ch
    i++
  }
  flush()
  return out
}

/** A label that names another site than the one it leads to shows the real address too. */
function linkLabel(label: string, href: string, depth: number): Inline[] {
  const children = parseInline(label, depth + 1).filter((n) => n.t !== 'link')
  const claimed = /(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})/i.exec(label)?.[1]?.toLowerCase()
  const host = href.startsWith('mailto:') ? '' : new URL(href).host.toLowerCase()
  if (children.length === 0) return [{ t: 'text', text: href }]
  if (claimed && host && claimed !== host && !host.endsWith(`.${claimed}`))
    return [...children, { t: 'text', text: ` (${host})` }]
  return children
}

function closingRun(text: string, from: number, len: number): number {
  let i = text.indexOf('`', from)
  while (i >= 0) {
    let n = 1
    while (text[i + n] === '`') n++
    if (n === len) return i
    i = text.indexOf('`', i + n)
  }
  return -1
}

const wordChar = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}_]/u.test(c)

/** Per mark: up to where no opening one has a closing one. A search that failed is never repeated. */
type Unclosed = Record<string, number>

function emphasis(
  text: string,
  i: number,
  unclosed: Unclosed,
): { t: 'strong' | 'em' | 'del'; body: string; next: number } | null {
  const ch = text[i] as string
  const double = text[i + 1] === ch
  if (ch === '~' && !double) return null
  const mark = double ? ch + ch : ch
  if (i < (unclosed[mark] ?? 0)) return null
  const from = i + mark.length
  if (/^\s|^$/.test(text.slice(from, from + 1))) return null
  // snake_case names are not emphasis.
  if (ch === '_' && wordChar(text[i - 1])) return null
  let j = from
  while (j < text.length) {
    const c = text[j] as string
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === '`') {
      const run = /^`+/.exec(text.slice(j, j + 40))?.[0] ?? '`'
      const end = closingRun(text, j + run.length, run.length)
      j = end > 0 ? end + run.length : j + run.length
      continue
    }
    if (text.startsWith(mark, j) && !/\s/.test(text[j - 1] as string)) {
      const longer = !double && text[j + 1] === ch
      if (longer) {
        // "**" inside a "*" span opens or closes a strong one; step over it.
        j += 2
        continue
      }
      if (
        ch === '_' &&
        /^(?:[\p{L}\p{N}_]|\.[\p{L}\p{N}])/u.test(text.slice(j + mark.length, j + mark.length + 4))
      ) {
        // The inside of a name: snake_case, __init__.py.
        j += mark.length
        continue
      }
      if (j > from)
        return {
          t: ch === '~' ? 'del' : double ? 'strong' : 'em',
          body: text.slice(from, j),
          next: j + mark.length,
        }
    }
    j++
  }
  unclosed[mark] = text.length
  return null
}

/** The sentence's punctuation is not part of the address; a closing bracket is when it was opened inside. */
function trimUrl(url: string): string {
  let s = url
  for (;;) {
    const last = s[s.length - 1]
    if (last !== undefined && /[.,;:!?*_~]/.test(last)) s = s.slice(0, -1)
    else if (last === ')' && s.split('(').length < s.split(')').length) s = s.slice(0, -1)
    else return s
  }
}

/** The text without its markup, for one-line previews and notifications. */
export function plainText(source: string): string {
  return parseMarkdown(source).map(blockText).join(' ').replace(/\s+/g, ' ').trim()
}

function blockText(b: Block): string {
  switch (b.t) {
    case 'p':
    case 'h':
      return inlineText(b.children)
    case 'marked':
      return `${MARKS[b.mark]}: ${inlineText(b.children)}`
    case 'pre':
      return b.text
    case 'quote':
      return b.children.map(blockText).join(' ')
    case 'list':
      return b.items.map((it) => it.children.map(blockText).join(' ')).join(' ')
    case 'table':
      return [b.head, ...b.rows].map((r) => r.map(inlineText).join(' ')).join(' ')
    case 'hr':
      return ''
  }
}

function inlineText(nodes: readonly Inline[]): string {
  return nodes
    .map((n) => (n.t === 'text' || n.t === 'code' ? n.text : n.t === 'br' ? ' ' : inlineText(n.children)))
    .join('')
}
