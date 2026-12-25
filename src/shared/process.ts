import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// The processes of this computer. A process is known by its number and by when it started: the number alone is
// given to another process later, and after a restart of the computer even soon.

export interface ProcInfo {
  pid: number
  ppid: number
  /** Command line (argv joined by spaces). */
  args: string
  /** The exact argv, where the platform gives it (Linux /proc/<pid>/cmdline); `ps` only joins it. */
  argv?: string[]
  /** Opaque, stable for the life of the process: `ps lstart` on macOS, /proc starttime ticks on Linux. */
  start?: string
}

export interface ProcessSource {
  info(pid: number): ProcInfo | undefined
}

const LSTART = String.raw`\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}`
const PS_LINE = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(${LSTART})\s+(.*)$`)

/** Parses `ps -o pid=,ppid=,lstart=,args=` output (one or many lines). */
export function parsePsOutput(output: string): ProcInfo[] {
  const out: ProcInfo[] = []
  for (const line of output.split('\n')) {
    const m = PS_LINE.exec(line)
    if (!m?.[1] || !m[2] || !m[3]) continue
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      start: m[3].replace(/\s+/g, ' '),
      args: (m[4] ?? '').trim(),
    })
  }
  return out
}

/** Parses /proc/<pid>/stat plus /proc/<pid>/cmdline. comm may hold spaces and parens: split at the last ')'. */
export function parseProcStat(pid: number, stat: string, cmdline: string): ProcInfo | undefined {
  const open = stat.indexOf('(')
  const close = stat.lastIndexOf(')')
  if (open < 0 || close < open) return undefined
  const comm = stat.slice(open + 1, close)
  const rest = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/)
  const ppid = Number(rest[1])
  if (!Number.isInteger(ppid)) return undefined
  const argv = cmdline.split('\0').filter(Boolean)
  const info: ProcInfo = { pid, ppid, args: argv.join(' ') || comm }
  if (argv.length > 0) info.argv = argv
  const start = rest[19]
  if (start && /^\d+$/.test(start)) info.start = start
  return info
}

class PsSource implements ProcessSource {
  private readonly cache = new Map<number, { at: number; info: ProcInfo | undefined }>()

  info(pid: number): ProcInfo | undefined {
    const now = Date.now()
    const hit = this.cache.get(pid)
    if (hit && now - hit.at < 1000) return hit.info
    let info: ProcInfo | undefined
    try {
      const out = execFileSync('ps', ['-ww', '-o', 'pid=,ppid=,lstart=,args=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        // The same text for the same process, whatever language and time zone the caller has.
        env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
      })
      info = parsePsOutput(out).find((p) => p.pid === pid)
    } catch {
      info = undefined
    }
    if (this.cache.size > 512) this.cache.clear()
    this.cache.set(pid, { at: now, info })
    return info
  }
}

class ProcfsSource implements ProcessSource {
  info(pid: number): ProcInfo | undefined {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      let cmdline = ''
      try {
        cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      } catch {}
      return parseProcStat(pid, stat, cmdline)
    } catch {
      return undefined
    }
  }
}

export function systemProcessSource(platform: NodeJS.Platform = process.platform): ProcessSource {
  if (platform === 'linux') return new ProcfsSource()
  if (platform === 'win32') return { info: () => undefined }
  return new PsSource()
}

/** A fixed process table (tests, and callers that already hold a snapshot). */
export function tableProcessSource(rows: readonly ProcInfo[]): ProcessSource {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  return { info: (pid) => byPid.get(pid) }
}

/** kill(pid, 0): ESRCH means gone; EPERM means it exists but belongs to someone else. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether that very process still runs, and not another one that got its number since. */
export function isRunning(
  p: { pid: number; start?: string | undefined },
  system: { pidAlive: (pid: number) => boolean; processSource: ProcessSource },
): boolean {
  if (!system.pidAlive(p.pid)) return false
  const start = p.start === undefined ? undefined : system.processSource.info(p.pid)?.start
  return start === undefined || start === p.start
}
