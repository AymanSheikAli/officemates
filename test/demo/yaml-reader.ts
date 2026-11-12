/**
 * Strict reader for the block-style YAML subset that src/demo/yaml.ts writes. Plain scalars are typed the
 * way YAML 1.1 parsers type them (yes/on/~ and friends, numbers in every notation, dates), so a value the
 * writer forgot to quote comes back different and fails a round-trip test.
 */

interface Line {
  indent: number
  text: string
  no: number
}

const BOOL_11 = /^(?:true|false|yes|no|on|off|y|n)$/i
const NULL_11 = /^(?:null|~)$/i
const NUMBER_11 =
  /^(?:[-+]?(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][-+]?\d+)?|0x[0-9a-fA-F_]+|0o?[0-7_]+|0b[01_]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/
const DATE_11 = /^\d{4}-\d\d?-\d\d?(?:[Tt ]|$)/
const INDICATOR = /^[-?:,[\]{}#&*!|>'"%@`]/

function plain(s: string, no: number): unknown {
  if (INDICATOR.test(s) && !/^-\d/.test(s))
    throw new Error(`line ${no}: plain scalar starts with an indicator: ${s}`)
  if (s.includes(': ') || s.includes(' #') || s.endsWith(':')) {
    throw new Error(`line ${no}: plain scalar contains YAML syntax: ${s}`)
  }
  if (NULL_11.test(s)) return null
  if (BOOL_11.test(s)) return /^(?:true|yes|on|y)$/i.test(s)
  if (NUMBER_11.test(s)) return Number(s.replace(/_/g, ''))
  if (DATE_11.test(s)) return new Date(s)
  return s
}

function scalar(s: string, no: number): unknown {
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error(`line ${no}: unterminated single quote`)
    const inner = s.slice(1, -1)
    if (/'(?!')/.test(inner.replace(/''/g, ''))) throw new Error(`line ${no}: stray quote`)
    return inner.replace(/''/g, "'")
  }
  if (s.startsWith('"')) return JSON.parse(s)
  if (s === '[]') return []
  if (s === '{}') return {}
  return plain(s, no)
}

/** Splits `key: value` / `key:`; undefined when the text is not a mapping entry. */
function splitKey(s: string, no: number): { key: string; rest: string } | undefined {
  let key: string
  let after: string
  if (s.startsWith("'")) {
    let i = 1
    for (; i < s.length; i++) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") i++
        else break
      }
    }
    key = s.slice(1, i).replace(/''/g, "'")
    after = s.slice(i + 1)
  } else if (s.startsWith('"')) {
    let i = 1
    for (; i < s.length; i++) {
      if (s[i] === '\\') i++
      else if (s[i] === '"') break
    }
    key = JSON.parse(s.slice(0, i + 1)) as string
    after = s.slice(i + 1)
  } else {
    const m = /^([^\s'"#][^:]*?):(?: |$)/.exec(s)
    if (!m) return undefined
    key = m[1] as string
    const typed = plain(key, no)
    if (typeof typed !== 'string') throw new Error(`line ${no}: key ${key} would not read as a string`)
    after = s.slice(key.length)
  }
  if (after === ':') return { key, rest: '' }
  if (after.startsWith(': ')) return { key, rest: after.slice(2).trim() }
  return undefined
}

export function readYaml(text: string): unknown {
  const lines: Line[] = []
  text.split('\n').forEach((raw, idx) => {
    if (raw.trim() === '') return
    if (raw.includes('\t')) throw new Error(`line ${idx + 1}: tab`)
    lines.push({ indent: raw.length - raw.trimStart().length, text: raw.trim(), no: idx + 1 })
  })
  let i = 0

  const node = (indent: number): unknown => {
    const line = lines[i]
    if (!line || line.indent !== indent) throw new Error(`expected a node at indent ${indent}`)
    return line.text.startsWith('- ') ? seq(indent) : map(indent)
  }

  const seq = (indent: number): unknown[] => {
    const out: unknown[] = []
    for (;;) {
      const line = lines[i]
      if (!line || line.indent !== indent || !line.text.startsWith('- ')) return out
      const content = line.text.slice(2)
      if (content.startsWith('- ')) {
        lines[i] = { ...line, indent: indent + 2, text: content }
        out.push(seq(indent + 2))
      } else if (splitKey(content, line.no)) {
        lines[i] = { ...line, indent: indent + 2, text: content }
        out.push(map(indent + 2))
      } else {
        out.push(scalar(content, line.no))
        i++
      }
    }
  }

  const map = (indent: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (;;) {
      const line = lines[i]
      if (!line || line.indent !== indent || line.text.startsWith('- ')) return out
      const kv = splitKey(line.text, line.no)
      if (!kv) throw new Error(`line ${line.no}: expected key: value, got ${line.text}`)
      if (kv.key in out) throw new Error(`line ${line.no}: duplicate key ${kv.key}`)
      i++
      if (kv.rest === '') {
        const next = lines[i]
        if (!next || next.indent <= indent) throw new Error(`line ${line.no}: ${kv.key} has no value`)
        out[kv.key] = node(next.indent)
      } else {
        out[kv.key] = scalar(kv.rest, line.no)
      }
    }
  }

  const result = node(0)
  if (i !== lines.length) throw new Error(`line ${lines[i]?.no}: unexpected content`)
  return result
}
