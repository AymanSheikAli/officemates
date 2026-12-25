import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { jsonLines } from './json-lines'

const dir = mkdtempSync(join(tmpdir(), 'om-lines-'))
const file = join(dir, 'records.log')
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('reads the finished lines of a file that another process is still writing', () => {
  expect(jsonLines(file)).toEqual([])
  for (const [written, records] of [
    ['', []],
    ['{"n":1', []],
    ['{"n":1}\n', [{ n: 1 }]],
    ['{"n":1}\n{"n"', [{ n: 1 }]],
    ['{"n":1}\n{"n":2}\n', [{ n: 1 }, { n: 2 }]],
  ] as const) {
    writeFileSync(file, written)
    expect(jsonLines(file), JSON.stringify(written)).toEqual(records)
  }
})
