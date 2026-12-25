import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Agents take the texts of the office literally, so these may only name tools an agent has.

const SRC = resolve(__dirname, '../../src')
const OLD_NAMES = /\b(set_status|(start|join|leave|end)_meeting|(share|get)_artifact|list_colleagues)\b/

describe('texts for agents', () => {
  it('name no tool that does not exist', () => {
    const files = ['hub', 'demo', 'cli', 'mcp', 'shared'].flatMap((folder) =>
      readdirSync(join(SRC, folder), { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))
        .map((f) => join(SRC, folder, f)),
    )
    expect(files.filter((f) => OLD_NAMES.test(readFileSync(f, 'utf8')))).toEqual([])
  })
})
