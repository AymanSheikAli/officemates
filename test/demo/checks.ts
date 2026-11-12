import { expect } from 'vitest'

export type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

function resolvePointer(doc: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) throw new Error(`external ref ${ref}`)
  let cur: unknown = doc
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
    if (!isObj(cur) || !(key in cur)) throw new Error(`unresolved ref ${ref}`)
    cur = cur[key]
  }
  return cur
}

function collectRefs(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) collectRefs(x, out)
  else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === '$ref' && typeof x === 'string') out.push(x)
      else collectRefs(x, out)
    }
  }
  return out
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

/** Structural OpenAPI 3.1 checks: the parts a linter or code generator would trip over. */
export function assertValidOpenApi(doc: unknown): void {
  if (!isObj(doc)) throw new Error('not a mapping')
  expect(doc.openapi).toBe('3.1.0')
  const info = doc.info as Obj
  expect(typeof info.title).toBe('string')
  expect(info.version).toMatch(/^\d+\.\d+\.\d+$/)
  for (const ref of collectRefs(doc)) resolvePointer(doc, ref)
  const opIds = new Set<string>()
  const paths = doc.paths as Obj
  expect(Object.keys(paths).length).toBeGreaterThan(0)
  for (const [path, item] of Object.entries(paths)) {
    expect(path.startsWith('/')).toBe(true)
    const templated = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1])
    for (const [method, raw] of Object.entries(item as Obj)) {
      expect(METHODS).toContain(method)
      const op = raw as Obj
      expect(typeof op.operationId).toBe('string')
      expect(opIds.has(op.operationId as string)).toBe(false)
      opIds.add(op.operationId as string)
      const responses = op.responses as Obj
      expect(Object.keys(responses).length).toBeGreaterThan(0)
      for (const [code, res] of Object.entries(responses)) {
        expect(code).toMatch(/^[1-5]\d\d$/)
        const r = res as Obj
        const resolved = (typeof r.$ref === 'string' ? resolvePointer(doc, r.$ref) : r) as Obj
        expect(typeof resolved.description).toBe('string')
      }
      const params = ((op.parameters as unknown[]) ?? []).map((p) => {
        const o = p as Obj
        return (typeof o.$ref === 'string' ? resolvePointer(doc, o.$ref) : o) as Obj
      })
      for (const name of templated) {
        const param = params.find((p) => p.in === 'path' && p.name === name)
        expect(param, `${method.toUpperCase()} ${path} declares {${name}}`).toBeDefined()
        expect(param?.required).toBe(true)
      }
      for (const p of params) expect(['query', 'path', 'header', 'cookie']).toContain(p.in)
    }
  }
  const schemas = (doc.components as Obj).schemas as Obj
  for (const [name, schema] of Object.entries(schemas)) {
    const s = schema as Obj
    expect(s.type ?? s.$ref ?? s.enum, `schema ${name}`).toBeDefined()
    if (Array.isArray(s.required)) {
      for (const field of s.required) expect(Object.keys(s.properties as Obj)).toContain(field)
    }
  }
}

/** Parses a unified diff and checks every hunk's line counts against its header. */
export function assertValidDiff(diff: string): number {
  const lines = diff.replace(/\n$/, '').split('\n')
  let hunks = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    if (line.startsWith('diff --git ')) {
      expect(lines[i + 1]).toMatch(/^index [0-9a-f]{7}\.\.[0-9a-f]{7} 100644$/)
      expect(lines[i + 2]).toMatch(/^--- a\//)
      expect(lines[i + 3]).toMatch(/^\+\+\+ b\//)
      i += 4
      continue
    }
    const m = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(line)
    if (!m) throw new Error(`unexpected diff line ${i + 1}: ${line}`)
    hunks++
    let oldLeft = Number(m[2])
    let newLeft = Number(m[4])
    i++
    while (oldLeft > 0 || newLeft > 0) {
      const l = lines[i]
      if (l === undefined) throw new Error('hunk ends early')
      const mark = l[0]
      if (mark === ' ') {
        oldLeft--
        newLeft--
      } else if (mark === '-') oldLeft--
      else if (mark === '+') newLeft--
      else throw new Error(`bad hunk line ${i + 1}: '${l}'`)
      i++
    }
    expect(oldLeft).toBe(0)
    expect(newLeft).toBe(0)
  }
  return hunks
}
