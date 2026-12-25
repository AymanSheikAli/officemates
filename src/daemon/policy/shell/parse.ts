// A small parser for bash and zsh: quotes ('..', "..", $'..'), backslash escapes, comments, $VAR, ${..}, $(..),
// backticks, $((..)), <(..) and >(..), here-docs, here-strings, redirections, subshells, pipelines and the list
// operators ; && || & and newlines. It never executes anything and judges nothing. Command text inside a word is
// parsed too, so `$(echo rm) -rf` is seen.

import { MAX_DEPTH } from '../limits'
import { findBacktick, findClose, findCloseBrace, isArithmetic, unescapeBackticks } from './delimiters'
import { decodeEscapes } from './escapes'
import type { Group, Piece, Pipeline, RawWord, Redirect, Script, ShellNode, SimpleCmd } from './syntax'

const EMPTY_DEEP: Script = { pipelines: [], malformed: false, deep: true, background: false }

export function parseShell(src: string, depth = 0): Script {
  if (depth > MAX_DEPTH) return EMPTY_DEEP
  return new ShellParser(src, depth).parse()
}

/**
 * Command substitutions inside text that is otherwise data (here-doc bodies, ${..} operands, $((..))).
 * `procs` adds <(..), >(..) and zsh =(..), which run in unquoted ${..} operands.
 */
export function harvestSubs(text: string, depth: number, procs = false): Script[] {
  const subs: Script[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if ((c === '$' || (procs && (c === '<' || c === '>' || c === '='))) && text[i + 1] === '(') {
      const close = findClose(text, i + 2)
      if (close < 0) break
      if (c === '$' && isArithmetic(text, i + 2, close))
        subs.push(...harvestSubs(text.slice(i + 3, close - 1), depth))
      else subs.push(parseShell(text.slice(i + 2, close), depth + 1))
      i = close
    } else if (c === '$' && text[i + 1] === '{' && /[\s|]/.test(text[i + 2] ?? '')) {
      // ${ cmd; } runs a command in newer shells
      const close = findCloseBrace(text, i + 2)
      if (close < 0) break
      subs.push(parseShell(text.slice(i + 2, close).replace(/^\|/, ''), depth + 1))
      i = close
    } else if (c === '`') {
      const end = findBacktick(text, i + 1)
      if (end < 0) break
      subs.push(parseShell(unescapeBackticks(text.slice(i + 1, end)), depth + 1))
      i = end
    }
  }
  return subs
}

const META_CHARS = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '(', ')', '<', '>'])
/** `>!`, `>>|` and similar are zsh spellings that overwrite whatever the noclobber option says. */
const REDIRECT_OPS = ['&>>', '&>', '<<<', '<<-', '<<', '<>', '<&', '>>', '>&', '<', '>']
/** Words after which a new command may start, also without a separator (`if (cmd)`, `do cmd`). */
const COMMAND_PREFIX = new Set([
  '!',
  '{',
  '}',
  'then',
  'else',
  'elif',
  'do',
  'if',
  'while',
  'until',
  'coproc',
  'time',
])
/** Commands whose parentheses are part of their own syntax. */
const PAREN_SYNTAX = new Set(['for', 'foreach', 'select', 'case', 'function'])

class ShellParser {
  private i = 0
  private malformed = false
  private deep = false
  private background = false
  private readonly pipelines: Pipeline[] = []
  private nodes: ShellNode[] = []
  private cmd: SimpleCmd = { t: 'cmd', words: [], redirects: [] }
  private lastGroup: Group | null = null
  private pendingHeredocs: Redirect[] = []
  /** Set after `|`, `&&`, `||`: a newline there continues the same list. */
  private continuation = false
  private inCondition = false
  /** First word of the current command that is not a keyword. */
  private firstWord: string | undefined
  private inCase = false
  /** Open `{` blocks. */
  private blocks = 0
  /** `(` skipped without starting a group, so that their `)` is not taken for the end of a case pattern. */
  private openParens = 0

  constructor(
    private readonly s: string,
    private readonly depth: number,
  ) {}

  parse(): Script {
    const s = this.s
    while (this.i < s.length) {
      const c = s[this.i] ?? ''
      const next = s[this.i + 1]
      if (c === ' ' || c === '\t' || c === '\r') {
        this.i++
      } else if (c === '\\' && next === '\n') {
        this.i += 2
      } else if (c === '\n') {
        this.i++
        if (!this.continuation) this.endPipeline()
        this.readHeredocBodies()
      } else if (c === '#') {
        while (this.i < s.length && s[this.i] !== '\n') this.i++
      } else if (c === ';') {
        this.i++
        while (s[this.i] === ';' || s[this.i] === '&') this.i++
        this.endPipeline()
      } else if (c === '&' && next === '&') {
        this.i += 2
        this.endPipeline()
        this.continuation = true
      } else if (c === '&' && next === '>') {
        this.readRedirect('')
      } else if (c === '&') {
        this.i++
        this.background = true
        this.endPipeline()
      } else if (c === '|' && next === '|') {
        this.i += 2
        this.endPipeline()
        this.continuation = true
      } else if (c === '|') {
        this.i += next === '&' ? 2 : 1
        this.endNode()
        this.continuation = true
      } else if (c === '(') {
        if (this.cmd.words.length === 0 && this.cmd.redirects.length === 0 && !this.lastGroup)
          this.readGroup()
        else if (!this.lastGroup && this.isGlobGroup()) this.pushWord()
        else {
          this.i++ // `name() { ...; }` function definitions and stray parens
          this.openParens++
        }
      } else if (c === ')') {
        // `case` patterns `a)` and `f()` definitions: what follows is a new command
        this.i++
        if (this.inCase && --this.openParens < 0) this.dropCasePattern()
        this.openParens = Math.max(0, this.openParens)
        this.endPipeline()
      } else if ((c === '<' || c === '>') && next !== '(') {
        this.readRedirect('')
      } else {
        const fd = /^\d{1,3}(?=[<>][^(])/.exec(s.slice(this.i, this.i + 5))
        if (fd) {
          this.i += fd[0].length
          this.readRedirect(fd[0])
          continue
        }
        this.pushWord()
      }
    }
    this.endPipeline()
    if (this.pendingHeredocs.length) this.readHeredocBodies()
    return {
      pipelines: this.pipelines,
      malformed: this.malformed,
      deep: this.deep,
      background: this.background,
    }
  }

  /** `*.ts | *.js)` in a case: the words are patterns and run nothing. */
  private dropCasePattern(): void {
    this.endNode()
    if (this.nodes.every((n) => n.t === 'cmd' && n.words.length === 1 && !n.redirects.length)) {
      const pieces = this.nodes.flatMap((n) => (n.t === 'cmd' ? (n.words[0]?.pieces ?? []) : []))
      if (pieces.every((p) => p.k === 'lit')) this.nodes = []
    }
  }

  private pushWord(): void {
    const w = (this.firstWord === undefined && this.readCommandStart()) || this.readWord()
    if (!w) {
      this.i++
      return
    }
    this.continuation = false
    if (this.lastGroup) this.endNode()
    if (w.raw === '{') this.blocks++
    else if (this.blocks > 0) this.endBlock(w)
    this.cmd.words.push(w)
    if (this.firstWord !== undefined || COMMAND_PREFIX.has(w.raw)) return
    this.firstWord = w.raw
    if (w.raw === 'case') this.inCase = true
    if (w.raw === '[[') this.readCondition()
  }

  /** Spellings that only count where a command starts: zsh `{cmd}` and bash `x[a b]=1 cmd`. */
  private readCommandStart(): RawWord | null {
    const s = this.s
    const start = this.i
    if (s[start] === '{') {
      const word = /^\{[^\s;|&()<>]+/.exec(s.slice(start, start + 200))?.[0]
      // Balanced braces are a brace expansion, {git,push}.
      if (!word || word.split('{').length === word.split('}').length) return null
      this.i++
      return { raw: '{', pieces: [{ k: 'lit', s: '{', q: false }] }
    }
    const subscript = /^(\w+\[)([^\]\n]{0,200}\s[^\]\n]{0,200})\]\+?=/.exec(s.slice(start, start + 400))
    if (!subscript) return null
    const pieces: Piece[] = [{ k: 'lit', s: `${subscript[1]}]=`, q: false }]
    const subs = this.arraySubs(subscript[2] ?? '', pieces)
    if (subs.length) pieces.push({ k: 'arith', raw: '', subs })
    this.i += subscript[0].length
    pieces.push(...(this.readWord()?.pieces ?? []))
    return { raw: s.slice(start, this.i), pieces }
  }

  /** zsh ends a block at a `}` glued to its last word: `{ git push -f}`. */
  private endBlock(w: RawWord): void {
    const last = w.pieces[w.pieces.length - 1]
    if (w.raw === '}') this.blocks--
    if (w.raw.length < 2 || last?.k !== 'lit' || last.q || !last.s.endsWith('}')) return
    const text = w.pieces.map((p) => (p.k === 'lit' && !p.q ? p.s : '')).join('')
    if (text.split('{').length >= text.split('}').length) return
    last.s = last.s.slice(0, -1)
    if (!last.s) w.pieces.pop()
    w.raw = w.raw.slice(0, -1)
    this.i--
  }

  /** `[[ .. ]]` up to its end: `&&`, `||`, `<`, `(` and newlines in it are operators of the test. */
  private readCondition(): void {
    this.inCondition = true
    while (this.i < this.s.length) {
      const w = this.readWord()
      if (!w) this.i++
      else {
        this.cmd.words.push(w)
        if (w.raw === ']]') {
          this.inCondition = false
          return
        }
      }
    }
    this.malformed = true
  }

  /**
   * True when the `(` at the cursor belongs to a zsh file pattern (`.en(v)`, `*(e:'code':)`): it follows an
   * argument, or is glued to a command name. bash rejects such a line.
   */
  private isGlobGroup(word?: string): boolean {
    if (this.inCondition || /^\(\s*\)/.test(this.s.slice(this.i, this.i + 20))) return false
    const first = this.firstWord ?? word
    return first !== undefined && !COMMAND_PREFIX.has(first) && !PAREN_SYNTAX.has(first)
  }

  private endNode(): void {
    if (this.lastGroup) {
      this.nodes.push(this.lastGroup)
      this.lastGroup = null
    }
    if (this.cmd.words.length || this.cmd.redirects.length) this.nodes.push(this.cmd)
    this.cmd = { t: 'cmd', words: [], redirects: [] }
    this.firstWord = undefined
  }

  private endPipeline(): void {
    this.endNode()
    if (this.nodes.length) this.pipelines.push({ nodes: this.nodes })
    this.nodes = []
    this.continuation = false
  }

  private nested(src: string): Script {
    if (this.depth + 1 > MAX_DEPTH) {
      this.deep = true
      return EMPTY_DEEP
    }
    const sc = parseShell(src, this.depth + 1)
    if (sc.deep) this.deep = true
    return sc
  }

  private readGroup(): void {
    const close = findClose(this.s, this.i + 1)
    if (close < 0) {
      this.malformed = true
      this.lastGroup = { t: 'group', body: this.nested(this.s.slice(this.i + 1)), redirects: [] }
      this.i = this.s.length
      return
    }
    this.lastGroup = { t: 'group', body: this.nested(this.s.slice(this.i + 1, close)), redirects: [] }
    this.i = close + 1
  }

  private readRedirect(fd: string): void {
    const s = this.s
    const op = REDIRECT_OPS.find((o) => s.startsWith(o, this.i)) ?? '>'
    this.i += op.length
    if (/^&?>>?$|^>&$/.test(op) && (s[this.i] === '|' || s[this.i] === '!')) this.i++
    while (s[this.i] === ' ' || s[this.i] === '\t') this.i++
    const r: Redirect = { fd, op }
    const target = this.readWord()
    if (op === '<<' || op === '<<-') {
      if (target) {
        const delim = target.pieces.map((p) => (p.k === 'lit' ? p.s : p.raw)).join('')
        const expand = !target.pieces.some((p) => p.k === 'lit' && p.q)
        r.heredoc = { delim, strip: op === '<<-', expand, body: '', subs: [] }
        this.pendingHeredocs.push(r)
      } else this.malformed = true
    } else if (target) r.target = target
    else this.malformed = true
    const host = this.lastGroup && this.cmd.words.length === 0 ? this.lastGroup : this.cmd
    host.redirects.push(r)
  }

  private readHeredocBodies(): void {
    const s = this.s
    for (const r of this.pendingHeredocs) {
      const h = r.heredoc
      if (!h) continue
      const lines: string[] = []
      while (this.i < s.length) {
        let end = s.indexOf('\n', this.i)
        if (end < 0) end = s.length
        const line = s.slice(this.i, end)
        this.i = Math.min(end + 1, s.length)
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break
        lines.push(line)
      }
      h.body = lines.join('\n')
      if (h.expand) h.subs = harvestSubs(h.body, this.depth)
    }
    this.pendingHeredocs = []
  }

  private readWord(): RawWord | null {
    const s = this.s
    const start = this.i
    const pieces: Piece[] = []
    const lit = (text: string, q: boolean) => {
      const last = pieces[pieces.length - 1]
      if (last && last.k === 'lit' && last.q === q) last.s += text
      else pieces.push({ k: 'lit', s: text, q })
    }
    while (this.i < s.length) {
      const c = s[this.i] ?? ''
      if (META_CHARS.has(c)) {
        if ((c === '<' || c === '>') && s[this.i + 1] === '(' && pieces.length === 0) {
          const close = findClose(s, this.i + 2)
          const end = close < 0 ? s.length : close
          if (close < 0) this.malformed = true
          pieces.push({
            k: 'proc',
            script: this.nested(s.slice(this.i + 2, end)),
            raw: s.slice(this.i, end + 1),
          })
          this.i = end + 1
          continue
        }
        const last = pieces[pieces.length - 1]
        const before = pieces.length === 1 && last?.k === 'lit' && !last.q ? last.s : undefined
        if (c === '(' && last?.k === 'lit' && !last.q && /(?:^|=)=$/.test(last.s)) {
          this.readTempFile(pieces, last)
          continue
        }
        if (c === '(' && before !== undefined && /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=$/.test(before)) {
          // array assignment a=(x y z): literal text, but substitutions inside still run
          const close = findClose(s, this.i + 1)
          const end = close < 0 ? s.length : close + 1
          if (close < 0) this.malformed = true
          const body = s.slice(this.i, end)
          lit(body, true)
          const subs = this.arraySubs(body.slice(1, -1), pieces)
          if (subs.length) pieces.push({ k: 'arith', raw: '', subs })
          this.i = end
          continue
        }
        if (c === '(' && this.isGlobGroup(s.slice(start, this.i))) {
          const close = findClose(s, this.i + 1)
          const end = close < 0 ? s.length : close
          if (close < 0) this.malformed = true
          pieces.push({ k: 'glob', body: s.slice(this.i + 1, end), raw: s.slice(this.i, end + 1) })
          this.i = end + 1
          continue
        }
        break
      }
      if (c === "'") {
        const e = s.indexOf("'", this.i + 1)
        if (e < 0) {
          this.malformed = true
          lit(s.slice(this.i + 1), true)
          this.i = s.length
        } else {
          lit(s.slice(this.i + 1, e), true)
          this.i = e + 1
        }
      } else if (c === '"') {
        this.i++
        this.readDouble(pieces, lit)
      } else if (c === '\\') {
        if (s[this.i + 1] === '\n') this.i += 2
        else if (this.i + 1 < s.length) {
          lit(s[this.i + 1] ?? '', true)
          this.i += 2
        } else {
          lit('\\', false)
          this.i++
        }
      } else if (c === '$') {
        this.readDollar(pieces, lit, false)
      } else if (c === '`') {
        this.readBacktick(pieces, false)
      } else {
        lit(c, false)
        this.i++
      }
    }
    if (this.i === start) return null
    return { pieces, raw: s.slice(start, this.i) }
  }

  /** zsh `=(cmd)`: the command runs and the word becomes the name of a file with its output. */
  private readTempFile(pieces: Piece[], equals: { s: string }): void {
    const close = findClose(this.s, this.i + 1)
    const end = close < 0 ? this.s.length : close
    if (close < 0) this.malformed = true
    equals.s = equals.s.slice(0, -1)
    if (!equals.s) pieces.pop()
    pieces.push({
      k: 'proc',
      script: this.nested(this.s.slice(this.i + 1, end)),
      raw: this.s.slice(this.i - 1, end + 1),
    })
    this.i = end + 1
  }

  /** Commands that run while the elements of an array are expanded; file patterns are kept as pieces. */
  private arraySubs(body: string, pieces: Piece[]): Script[] {
    const subs: Script[] = []
    // A leading word keeps a parenthesis at the start from being read as a subshell.
    const script = this.nested(`: ${body.replace(/\n/g, ' ')}`)
    if (script.malformed) this.malformed = true
    for (const node of script.pipelines.flatMap((p) => p.nodes)) {
      for (const p of node.t === 'cmd' ? node.words.flatMap((w) => w.pieces) : []) {
        if (p.k === 'sub' || p.k === 'proc') subs.push(p.script)
        else if (p.k === 'var' || p.k === 'arith') subs.push(...p.subs)
        else if (p.k === 'glob') pieces.push(p)
      }
    }
    return subs
  }

  /** Body of a double-quoted string; `this.i` is just past the opening quote. */
  private readDouble(pieces: Piece[], lit: (t: string, q: boolean) => void): void {
    const s = this.s
    while (this.i < s.length) {
      const c = s[this.i] ?? ''
      if (c === '"') {
        this.i++
        return
      }
      if (c === '\\') {
        const n = s[this.i + 1]
        if (n === '\n') this.i += 2
        else if (n === '$' || n === '`' || n === '"' || n === '\\') {
          lit(n, true)
          this.i += 2
        } else {
          lit('\\', true)
          this.i++
        }
      } else if (c === '$') this.readDollar(pieces, lit, true)
      else if (c === '`') this.readBacktick(pieces, true)
      else {
        lit(c, true)
        this.i++
      }
    }
    this.malformed = true
  }

  private readDollar(pieces: Piece[], lit: (t: string, q: boolean) => void, q: boolean): void {
    const s = this.s
    const n = s[this.i + 1] ?? ''
    if (n === "'" && !q) {
      let j = this.i + 2
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1
      if (j >= s.length) this.malformed = true
      lit(decodeEscapes(s.slice(this.i + 2, Math.min(j, s.length))), true)
      this.i = Math.min(j + 1, s.length)
    } else if (n === '"' && !q) {
      this.i += 2
      this.readDouble(pieces, lit)
    } else if (n === '(') {
      const close = findClose(s, this.i + 2)
      if (close < 0) {
        this.malformed = true
        const raw = s.slice(this.i)
        pieces.push({ k: 'sub', script: this.nested(s.slice(this.i + 2)), q, raw })
        this.i = s.length
        return
      }
      const raw = s.slice(this.i, close + 1)
      if (isArithmetic(s, this.i + 2, close)) {
        pieces.push({ k: 'arith', raw, subs: harvestSubs(s.slice(this.i + 3, close - 1), this.depth) })
      } else {
        pieces.push({ k: 'sub', script: this.nested(s.slice(this.i + 2, close)), q, raw })
      }
      this.i = close + 1
    } else if (n === '{') {
      const close = findCloseBrace(s, this.i + 2)
      const end = close < 0 ? s.length : close
      if (close < 0) this.malformed = true
      const body = s.slice(this.i + 2, end)
      if (/^[\s|]/.test(body)) {
        // ${ cmd; } and ${| cmd; } run a command in newer shells
        const raw = s.slice(this.i, end + 1)
        pieces.push({ k: 'sub', script: this.nested(body.replace(/^\|/, '')), q, raw })
        this.i = end + 1
        return
      }
      // ${#x} (length) and ${!x} (indirection) keep the whole body as the operator: never static
      const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])([\s\S]*)$/.exec(body)
      const special = body.length > 1 && (body.startsWith('#') || body.startsWith('!'))
      const name = special ? body.replace(/^[#!]/, '') : (m?.[1] ?? '')
      const op = special || !m ? body : (m[2] ?? '')
      const subs = harvestSubs(op, this.depth, !q)
      pieces.push({ k: 'var', name, op, q, raw: s.slice(this.i, end + 1), subs })
      this.i = end + 1
    } else if (/[A-Za-z_]/.test(n)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i + 1)) as RegExpExecArray
      pieces.push({ k: 'var', name: m[0], op: '', q, raw: `$${m[0]}`, subs: [] })
      this.i += 1 + m[0].length
    } else if (/[0-9@*#?$!-]/.test(n) && n !== '') {
      pieces.push({ k: 'var', name: n, op: '', q, raw: `$${n}`, subs: [] })
      this.i += 2
    } else {
      lit('$', q)
      this.i++
    }
  }

  private readBacktick(pieces: Piece[], q: boolean): void {
    const s = this.s
    const end = findBacktick(s, this.i + 1)
    const stop = end < 0 ? s.length : end
    if (end < 0) this.malformed = true
    const raw = s.slice(this.i, stop + 1)
    pieces.push({ k: 'sub', script: this.nested(unescapeBackticks(s.slice(this.i + 1, stop))), q, raw })
    this.i = stop + 1
  }
}
