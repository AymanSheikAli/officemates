import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { Vendor } from '../shared/protocol'

// Process ancestry, used only when the caller cannot name the agent runtime directly (an MCP server
// started through npx or a shell wrapper). Claude Code gives hooks CLAUDE_PID and a directly spawned MCP
// server has the runtime as its parent, so most lookups never get here. The start time guards against
// pid reuse: an agent runtime is keyed by pid plus start time.

export interface ProcInfo {
  pid: number
  ppid: number
  /** Command line (argv joined by spaces). */
  args: string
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
  const args = cmdline.split('\0').filter(Boolean).join(' ')
  const info: ProcInfo = { pid, ppid, args: args || comm }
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
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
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

function firstToken(args: string): string {
  const t = args.trim().split(/\s+/)[0] ?? ''
  return t.slice(t.lastIndexOf('/') + 1)
}

/** Which agent runtime a process is, if any. Strict on purpose: plugin paths often contain "claude". */
export function runtimeVendor(info: Pick<ProcInfo, 'args'>): Vendor | undefined {
  const args = info.args
  const exe = firstToken(args)
  if (exe === 'claude' || exe === 'claude.exe') return 'claude-code'
  if (/\/claude\/versions\/[^/\s]+(\s|$)/.test(args)) return 'claude-code'
  if (/@anthropic-ai\/claude-code\/cli\.(m?js)\b/.test(args)) return 'claude-code'
  if (exe === 'codex' || /@openai\/codex\//.test(args)) return 'codex'
  return undefined
}

/**
 * `claude -p` / `--print`: an unattended run. Claude Code keeps such a run open while background hooks
 * are pending, so the idle listener must not park in one.
 */
export function isPrintMode(info: Pick<ProcInfo, 'args'> | undefined): boolean {
  if (!info) return false
  return info.args
    .trim()
    .split(/\s+/)
    .slice(1)
    .some((t) => t === '-p' || t === '--print')
}

export interface RuntimeHit {
  pid: number
  vendor: Vendor
  start?: string
}

/** Walks up from `pid` (inclusive) to the nearest agent runtime. */
export function findRuntime(pid: number, source: ProcessSource, maxDepth = 8): RuntimeHit | undefined {
  let cur = pid
  const seen = new Set<number>()
  for (let depth = 0; depth < maxDepth && cur > 1 && !seen.has(cur); depth++) {
    seen.add(cur)
    const info = source.info(cur)
    if (!info) return undefined
    const vendor = runtimeVendor(info)
    if (vendor)
      return info.start === undefined ? { pid: cur, vendor } : { pid: cur, vendor, start: info.start }
    cur = info.ppid
  }
  return undefined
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
