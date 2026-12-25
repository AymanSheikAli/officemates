import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isRunning,
  parseProcStat,
  parsePsOutput,
  pidAlive,
  systemProcessSource,
  tableProcessSource,
} from '../../src/shared/process'

afterEach(() => vi.unstubAllEnvs())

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

describe('the processes of this computer', () => {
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

  it('tells the same start time after the computer has moved to another time zone', () => {
    const startIn = (zone: string) => {
      vi.stubEnv('TZ', zone)
      return systemProcessSource().info(process.pid)?.start
    }
    expect(startIn('Asia/Tokyo')).toBe(startIn('America/New_York'))
  })

  it('knows a process by its number and by when it started', () => {
    const processSource = tableProcessSource([
      { pid: 812, ppid: 1, args: 'node cli.mjs', start: 'today' },
      { pid: 813, ppid: 1, args: 'node cli.mjs' },
    ])
    const system = { pidAlive: (pid: number) => pid !== 900, processSource }
    expect(isRunning({ pid: 812, start: 'today' }, system)).toBe(true)
    expect(isRunning({ pid: 812, start: 'yesterday' }, system)).toBe(false)
    expect(isRunning({ pid: 900, start: 'today' }, system)).toBe(false)
    // Nothing to compare: the number has to do.
    expect(isRunning({ pid: 812 }, system)).toBe(true)
    expect(isRunning({ pid: 813, start: 'today' }, system)).toBe(true)
  })
})
