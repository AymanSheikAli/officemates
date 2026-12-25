import { describe, expect, it } from 'vitest'
import { findRuntime, isPrintMode, runtimeBehindWrapper, runtimeVendor } from '../../src/daemon/ancestry'
import { tableProcessSource } from '../../src/shared/process'

describe('runtime detection', () => {
  it('recognises claude installs and codex', () => {
    expect(runtimeVendor({ args: 'claude -p hi' })).toBe('claude-code')
    expect(runtimeVendor({ args: '/Users/u/.local/bin/claude' })).toBe('claude-code')
    expect(runtimeVendor({ args: '/Users/u/.local/share/claude/versions/2.1.316 --resume x' })).toBe(
      'claude-code',
    )
    expect(runtimeVendor({ args: 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js' })).toBe(
      'claude-code',
    )
    expect(runtimeVendor({ args: '/opt/homebrew/bin/codex exec' })).toBe('codex')
  })
  it('is not fooled by plugin paths that mention claude', () => {
    expect(
      runtimeVendor({ args: 'node /Users/u/.claude/plugins/cache/officemates/dist/cli.mjs mcp' }),
    ).toBeUndefined()
    expect(runtimeVendor({ args: 'node /x/claude-code-plugins/server.js' })).toBeUndefined()
    expect(runtimeVendor({ args: '/bin/zsh -c claude-ish' })).toBeUndefined()
  })

  it('detects unattended print-mode runs', () => {
    expect(isPrintMode({ args: 'claude -p Reply READY' })).toBe(true)
    expect(isPrintMode({ args: 'claude --print --input-format stream-json' })).toBe(true)
    expect(isPrintMode({ args: 'claude' })).toBe(false)
    expect(
      isPrintMode({ args: '/x/native-binary/claude --output-format stream-json --input-format stream-json' }),
    ).toBe(false)
    expect(isPrintMode({ args: '-p' })).toBe(false)
    expect(isPrintMode(undefined)).toBe(false)
  })

  it('walks up through wrappers to the runtime (npx / sh in between)', () => {
    const table = tableProcessSource([
      { pid: 500, ppid: 400, args: 'node /tmp/_npx/officemates/dist/cli.mjs mcp' },
      { pid: 400, ppid: 300, args: 'npm exec officemates mcp' },
      { pid: 300, ppid: 200, args: '/bin/sh -c npx officemates mcp' },
      { pid: 200, ppid: 100, args: 'claude', start: 'Wed Nov 11 19:31:58 2026' },
      { pid: 100, ppid: 1, args: '/bin/zsh' },
    ])
    expect(findRuntime(500, table)).toEqual({
      pid: 200,
      vendor: 'claude-code',
      start: 'Wed Nov 11 19:31:58 2026',
    })
    expect(findRuntime(200, table)?.pid).toBe(200)
    expect(findRuntime(100, table)).toBeUndefined()
    expect(findRuntime(999, table)).toBeUndefined()
  })

  it('finds the runtime behind a wrapper, and only behind a wrapper', () => {
    const over = (...args: string[]) =>
      tableProcessSource([
        ...args.map((a, i) => ({ pid: 10 + i, ppid: 11 + i, args: a })),
        { pid: 10 + args.length, ppid: 1, args: '/usr/local/bin/claude', start: 'T' },
      ])
    for (const wrappers of [
      ['npm exec officemates mcp'],
      ['node /usr/lib/node_modules/npm/bin/npx-cli.js officemates mcp'],
      ['sh -c "officemates mcp"', 'npm exec officemates mcp'],
      ['-zsh'],
    ])
      expect(runtimeBehindWrapper(10, over(...wrappers))).toEqual({
        pid: 10 + wrappers.length,
        vendor: 'claude-code',
        start: 'T',
      })
    expect(runtimeBehindWrapper(10, over('node /srv/tool.js'))).toBeUndefined()
    expect(runtimeBehindWrapper(10, over('node /srv/npx-helper/tool.js'))).toBeUndefined()
    expect(runtimeBehindWrapper(10, over())).toBeUndefined()
    expect(runtimeBehindWrapper(99, over())).toBeUndefined()
  })

  it('stops on cycles and depth', () => {
    const loop = tableProcessSource([
      { pid: 10, ppid: 11, args: 'a' },
      { pid: 11, ppid: 10, args: 'b' },
    ])
    expect(findRuntime(10, loop)).toBeUndefined()
  })
})
