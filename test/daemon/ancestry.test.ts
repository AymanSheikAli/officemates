import { describe, expect, it } from 'vitest'
import {
  findRuntime,
  isPrintMode,
  parseProcStat,
  parsePsOutput,
  pidAlive,
  runtimeBehindWrapper,
  runtimeVendor,
  systemProcessSource,
  tableProcessSource,
} from '../../src/daemon/ancestry'

// Captured shapes of `ps -ww -o pid=,ppid=,lstart=,args=` on macOS (day-of-month is space padded).
const PS_FIXTURE = [
  '73636 73241 Wed Nov 11 19:32:01 2026     node /Users/u/.claude/plugins/cache/officemates/dist/cli.mjs mcp',
  '73241 73236 Wed Nov 11 19:31:58 2026     claude -p Do exactly these steps',
  '73236 73235 Wed Nov 11 19:31:57 2026     /bin/zsh -l',
  '    1     0 Thu Jan  1 04:01:44 1970     /sbin/launchd',
  '69959 57184 Wed Nov 11 19:15:02 2026     /Users/u/.vscode/extensions/anthropic.claude-code-2.1.322-darwin-x64/resources/native-binary/claude --output-format stream-json',
  'garbage line',
].join('\n')

describe('ps parsing (macOS)', () => {
  it('parses pid, ppid, start time and args', () => {
    const rows = parsePsOutput(PS_FIXTURE)
    expect(rows).toHaveLength(5)
    expect(rows[0]).toEqual({
      pid: 73636,
      ppid: 73241,
      start: 'Wed Nov 11 19:32:01 2026',
      args: 'node /Users/u/.claude/plugins/cache/officemates/dist/cli.mjs mcp',
    })
    expect(rows[3]).toMatchObject({
      pid: 1,
      ppid: 0,
      start: 'Thu Jan 1 04:01:44 1970',
      args: '/sbin/launchd',
    })
  })
})

describe('/proc parsing (Linux)', () => {
  it('splits at the last paren so odd comm names work', () => {
    const stat = '4242 (we ird) (x)) S 4100 4242 4100 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 200'
    const info = parseProcStat(4242, stat, 'claude\0--resume\0abc\0')
    expect(info).toEqual({
      pid: 4242,
      ppid: 4100,
      args: 'claude --resume abc',
      argv: ['claude', '--resume', 'abc'],
      start: '987654',
    })
  })
  it('falls back to comm when cmdline is empty and rejects garbage', () => {
    expect(parseProcStat(7, '7 (kworker/0:1) I 2 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 55 0 0', '')?.args).toBe(
      'kworker/0:1',
    )
    expect(parseProcStat(7, 'nonsense', '')).toBeUndefined()
  })
})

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

  it('reads this process from the real system', () => {
    const src = systemProcessSource()
    const me = src.info(process.pid)
    expect(me?.pid).toBe(process.pid)
    expect(me?.ppid).toBe(process.ppid)
    expect(me?.start).toBeTruthy()
    expect(src.info(process.pid)?.start).toBe(me?.start)
    expect(pidAlive(process.pid)).toBe(true)
    expect(pidAlive(2 ** 22 + 12345)).toBe(false)
    expect(pidAlive(-1)).toBe(false)
  })
})
