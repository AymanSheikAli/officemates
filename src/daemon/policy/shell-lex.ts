// A small POSIX shell word splitter for secret detection and activity labels. Pure, no dependencies.
//
// It is not a full parser. It finds words, quotes, operators, redirections, comments and here-documents
// well enough to point at the characters of an argument in the original text, which is all the callers
// need: the scrubber redacts a flag's value in place and the activity label masks it.

export interface ShellWord {
  /** The word with quotes removed and escapes resolved. */
  value: string
  /** Source offset of each character of `value`. */
  at: number[]
  /** Source range of the whole word, quotes included. */
  start: number
  end: number
  /** True when any part of the word was quoted. */
  quoted: boolean
}

export interface ShellRedirect {
  op: string
  start: number
  end: number
  target?: ShellWord
}

export interface SimpleCommand {
  words: ShellWord[]
  redirects: ShellRedirect[]
  /** The operator after the command: | || && ; ;; & |& ( ) or a newline; '' at the end of the text. */
  op: string
  start: number
  end: number
}

export interface Lexed {
  commands: SimpleCommand[]
  /** Source ranges of comments. */
  comments: Array<[number, number]>
  /** Source ranges of here-document bodies (the lines after `<<EOF`, the closing line included). */
  heredocs: Array<[number, number]>
  /** Where lexing stopped. */
  end: number
}

export interface LexOptions {
  /** Stop at the end of the first line (a backslash before the newline continues it). Unclosed quotes stay literal. */
  line?: boolean
  /** Upper bound on the characters examined. */
  max?: number
}

const OPERATORS = ['&&', '||', ';;', '|&', '|', '&', ';', '(', ')'] as const
const REDIRECT = /^(?:\d{1,2})?(?:<<<|<<-|<<|<>|<&|>>|>&|>\||&>>|&>|>|<)/
const WORD_END = new Set([' ', '\t', '\r', '\n', '|', '&', ';', '(', ')', '<', '>'])

function newCommand(at: number): SimpleCommand {
  return { words: [], redirects: [], op: '', start: at, end: at }
}

/** End of the line that starts at or after `i` (the index of its newline, or `to`). */
function lineEnd(text: string, i: number, to: number): number {
  const n = text.indexOf('\n', i)
  return n < 0 || n > to ? to : n
}

/** Index just past the `close` that matches the opener at `i` (nested pairs and quotes skipped). */
function skipBalanced(text: string, i: number, to: number, open: string, close: string): number {
  let depth = 0
  for (let k = i; k < to; k++) {
    const c = text[k]
    if (c === '\\') {
      k++
      continue
    }
    if (c === "'") {
      const q = text.indexOf("'", k + 1)
      if (q < 0 || q >= to) return to
      k = q
      continue
    }
    if (c === '"') {
      let q = k + 1
      while (q < to && text[q] !== '"') q += text[q] === '\\' ? 2 : 1
      k = q
      continue
    }
    if (c === open) depth++
    else if (c === close) {
      depth--
      if (depth === 0) return k + 1
    }
  }
  return to
}

function readWord(text: string, start: number, to: number, line: boolean): ShellWord {
  let value = ''
  const at: number[] = []
  let quoted = false
  let i = start
  const lit = (k: number) => {
    value += text[k]
    at.push(k)
  }
  while (i < to) {
    const c = text[i] as string
    if (WORD_END.has(c)) {
      // `<(...)` and `>(...)` (process substitution) inside or at the start of a word stay part of it.
      if ((c === '<' || c === '>') && text[i + 1] === '(' && i === start) {
        const e = skipBalanced(text, i + 1, line ? lineEnd(text, i, to) : to, '(', ')')
        for (let k = i; k < e; k++) lit(k)
        i = e
        continue
      }
      break
    }
    if (c === '\\') {
      if (text[i + 1] === '\n') {
        i += 2
        continue
      }
      if (i + 1 < to) lit(i + 1)
      i += 2
      continue
    }
    if (c === "'" || (c === '$' && text[i + 1] === "'")) {
      const open = c === '$' ? i + 1 : i
      const limit = line ? lineEnd(text, open + 1, to) : to
      let close = -1
      for (let k = open + 1; k < limit; k++) {
        if (text[k] === '\\' && c === '$') {
          k++
          continue
        }
        if (text[k] === "'") {
          close = k
          break
        }
      }
      if (close < 0) {
        // Unclosed quote: an apostrophe in prose. Keep it as a literal character.
        lit(i)
        i++
        continue
      }
      quoted = true
      for (let k = open + 1; k < close; k++) {
        if (c === '$' && text[k] === '\\' && k + 1 < close) {
          k++
          lit(k)
          continue
        }
        lit(k)
      }
      i = close + 1
      continue
    }
    if (c === '"') {
      const limit = line ? lineEnd(text, i + 1, to) : to
      let close = -1
      for (let k = i + 1; k < limit; k++) {
        if (text[k] === '\\') {
          k++
          continue
        }
        if (text[k] === '"') {
          close = k
          break
        }
      }
      if (close < 0) {
        lit(i)
        i++
        continue
      }
      quoted = true
      for (let k = i + 1; k < close; k++) {
        if (text[k] === '\\' && '"\\$`\n'.includes(text[k + 1] ?? '')) {
          k++
          if (text[k] !== '\n') lit(k)
          continue
        }
        lit(k)
      }
      i = close + 1
      continue
    }
    if (c === '$' && (text[i + 1] === '(' || text[i + 1] === '{')) {
      const lim = line ? lineEnd(text, i, to) : to
      const e =
        text[i + 1] === '('
          ? skipBalanced(text, i + 1, lim, '(', ')')
          : skipBalanced(text, i + 1, lim, '{', '}')
      for (let k = i; k < e; k++) lit(k)
      i = e
      continue
    }
    if (c === '`') {
      const lim = line ? lineEnd(text, i, to) : to
      let e = i + 1
      while (e < lim && text[e] !== '`') e += text[e] === '\\' ? 2 : 1
      e = Math.min(e + 1, lim)
      for (let k = i; k < e; k++) lit(k)
      i = e
      continue
    }
    lit(i)
    i++
  }
  return { value, at, start, end: i, quoted }
}

/**
 * Splits shell text into simple commands. With `line`, it stops at the end of the first line, which is
 * how the scrubber reads a command that appears inside a message.
 */
export function lexShell(text: string, from = 0, to = text.length, opts: LexOptions = {}): Lexed {
  const line = opts.line === true
  const limit = Math.min(to, opts.max === undefined ? to : from + opts.max)
  const commands: SimpleCommand[] = []
  const comments: Array<[number, number]> = []
  const heredocs: Array<[number, number]> = []
  let cur = newCommand(from)
  let pendingTarget: ShellRedirect | undefined
  const pendingDocs: Array<{ delim: string; strip: boolean }> = []
  const finish = (op: string, at: number) => {
    cur.op = op
    cur.end = at
    if (cur.words.length > 0 || cur.redirects.length > 0) commands.push(cur)
    cur = newCommand(at + op.length)
  }
  let i = from
  while (i < limit) {
    const c = text[i] as string
    if (c === ' ' || c === '\t' || c === '\r') {
      i++
      continue
    }
    if (c === '\\' && text[i + 1] === '\n') {
      i += 2
      continue
    }
    if (c === '\n') {
      if (pendingDocs.length > 0) {
        // Here-document bodies follow the line that opened them.
        let k = i + 1
        while (pendingDocs.length > 0 && k < limit) {
          const doc = pendingDocs.shift() as { delim: string; strip: boolean }
          const bodyStart = k
          let end = limit
          while (k < limit) {
            const e = lineEnd(text, k, limit)
            const ln = text.slice(k, e)
            k = e + 1
            if ((doc.strip ? ln.replace(/^\t+/, '') : ln) === doc.delim) {
              end = e
              break
            }
          }
          heredocs.push([bodyStart, Math.min(end, limit)])
        }
        finish('\n', i)
        if (line) return { commands, comments, heredocs, end: i }
        i = Math.max(i + 1, k)
        continue
      }
      finish('\n', i)
      if (line) return { commands, comments, heredocs, end: i }
      i++
      continue
    }
    if (c === '#' && (i === from || /[\s;&|()]/.test(text[i - 1] ?? ''))) {
      const e = lineEnd(text, i, limit)
      comments.push([i, e])
      i = e
      continue
    }
    if (!(c === '<' || c === '>') || text[i + 1] !== '(') {
      const r = /[\d<>&]/.test(c) ? REDIRECT.exec(text.slice(i, i + 5)) : null
      if (r && !(c === '&' && text[i + 1] === '&')) {
        const op = r[0]
        const redirect: ShellRedirect = { op, start: i, end: i + op.length }
        cur.redirects.push(redirect)
        i += op.length
        // `>&2` and `2>&1` name a descriptor, not a file; the target is still read as a word.
        pendingTarget = redirect
        continue
      }
      const operator = OPERATORS.find((o) => text.startsWith(o, i))
      if (operator) {
        finish(operator, i)
        i += operator.length
        continue
      }
    }
    const w = readWord(text, i, limit, line)
    if (w.end === i) {
      // Nothing consumed (a stray character the word reader stops at): step over it.
      i++
      continue
    }
    i = w.end
    if (pendingTarget) {
      pendingTarget.target = w
      pendingTarget.end = w.end
      const op = pendingTarget.op.replace(/^\d+/, '')
      if (op === '<<' || op === '<<-') pendingDocs.push({ delim: w.value, strip: op === '<<-' })
      pendingTarget = undefined
    } else cur.words.push(w)
  }
  finish('', limit)
  return { commands, comments, heredocs, end: limit }
}

/** Source range covering characters [from, to) of a word's value. */
export function valueRange(w: ShellWord, from: number, to = w.value.length): [number, number] | undefined {
  if (to <= from || from < 0 || to > w.at.length) return undefined
  return [w.at[from] as number, (w.at[to - 1] as number) + 1]
}
