/**
 * Minimal block-style YAML emitter for the demo's artifacts. Strict on purpose: anything that could
 * read as a number, boolean, null or YAML syntax is quoted, so the output parses back to the input.
 */

export type YamlScalar = string | number | boolean | null
export type YamlValue = YamlScalar | readonly YamlValue[] | { readonly [key: string]: YamlValue }

const RESERVED = /^(?:true|false|yes|no|on|off|y|n|null|~)$/i
/** Plain (unquoted) string values: start with a letter, '_' or '/', no ':' or '#'. */
const PLAIN_VALUE = /^[A-Za-z_/][A-Za-z0-9 _/.,()+-]*$/
/** Plain mapping keys: identifiers, `$ref`, media types and simple paths. */
const PLAIN_KEY = /^[A-Za-z_$/][A-Za-z0-9_$./+-]*$/
// U+2028/U+2029 are built from code points: written raw they would end a regular expression literal.
const LINE_SEPARATORS = String.fromCharCode(0x2028, 0x2029)
const NEEDS_DOUBLE_QUOTES = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f${LINE_SEPARATORS}]`)
const JSON_UNESCAPED = new RegExp(`[\\x7f-\\x9f${LINE_SEPARATORS}]`, 'g')

function isMapping(v: YamlValue): v is { readonly [key: string]: YamlValue } {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isInline(v: YamlValue): boolean {
  if (v === null || typeof v !== 'object') return true
  return Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0
}

function doubleQuoted(s: string): string {
  // JSON escapes are a subset of YAML double-quoted escapes; C1 controls and line separators need \u too.
  return JSON.stringify(s).replace(
    JSON_UNESCAPED,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

export function yamlString(s: string): string {
  if (s === '') return "''"
  if (NEEDS_DOUBLE_QUOTES.test(s)) return doubleQuoted(s)
  if (PLAIN_VALUE.test(s) && !RESERVED.test(s) && !s.endsWith(' ')) return s
  return `'${s.replace(/'/g, "''")}'`
}

function yamlKey(k: string): string {
  if (PLAIN_KEY.test(k) && !RESERVED.test(k)) return k
  return yamlString(k) === k ? `'${k}'` : yamlString(k)
}

function inline(v: YamlValue): string {
  if (v === null) return 'null'
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError('YAML: non-finite number')
    return String(v)
  }
  if (typeof v === 'string') return yamlString(v)
  return Array.isArray(v) ? '[]' : '{}'
}

function emitMapping(map: { readonly [key: string]: YamlValue }, indent: number, out: string[]): void {
  const pad = ' '.repeat(indent)
  for (const [k, v] of Object.entries(map)) {
    if (isInline(v)) {
      out.push(`${pad}${yamlKey(k)}: ${inline(v)}`)
    } else {
      out.push(`${pad}${yamlKey(k)}:`)
      emitBlock(v, indent + 2, out)
    }
  }
}

function emitSequence(seq: readonly YamlValue[], indent: number, out: string[]): void {
  const pad = ' '.repeat(indent)
  for (const item of seq) {
    if (isInline(item)) {
      out.push(`${pad}- ${inline(item)}`)
      continue
    }
    // Compact form: the item's first line shares the dash, the rest is indented under it.
    const sub: string[] = []
    emitBlock(item, indent + 2, sub)
    sub[0] = `${pad}- ${(sub[0] ?? '').slice(indent + 2)}`
    out.push(...sub)
  }
}

function emitBlock(v: YamlValue, indent: number, out: string[]): void {
  if (Array.isArray(v)) emitSequence(v, indent, out)
  else if (isMapping(v)) emitMapping(v, indent, out)
  else out.push(`${' '.repeat(indent)}${inline(v)}`)
}

/** Serializes a mapping or sequence as block-style YAML (2-space indent, trailing newline). */
export function toYaml(value: YamlValue): string {
  const out: string[] = []
  if (isInline(value)) out.push(inline(value))
  else emitBlock(value, 0, out)
  return `${out.join('\n')}\n`
}
