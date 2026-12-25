import { resolve } from 'node:path'
import { hubDataDir, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { type DaemonView, readDaemon } from '../daemon-status'
import { checkAgents } from '../doctor/agents'
import type { Check, CheckStatus } from '../doctor/check'
import { checkComputer } from '../doctor/computer'
import { checkOffice } from '../doctor/office'
import { probeHub } from '../hub-control'
import { readHubState } from '../hub-state'
import { out, style } from '../ui'

const HELP = `Usage: officemates doctor [--json]

Checks everything the office chat needs on this computer and says what to fix: Node and file permissions,
the way to the office, approval, versions, what messages may do here (\`officemates allow\`), the Claude Code
and Codex setup, and whether a message wakes the sessions that are idle now.`

/** The daemon hears the hub's version when it connects; the hub of this computer wrote it down. */
async function hubVersion(
  daemon: DaemonView | undefined,
  hubId: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const reported = daemon?.report?.hub?.version
  if (reported) return reported
  const local = await probeHub(resolve(hubDataDir(env)))
  return local?.hubId === hubId ? local.state.version : undefined
}

export async function runChecks(env: NodeJS.ProcessEnv = process.env): Promise<Check[]> {
  const home = officematesHome(env)
  const { checks, config } = checkComputer(home, env)
  const daemon = config && (await readDaemon(home))
  if (config) {
    const version = await hubVersion(daemon, config.hubId, env)
    checks.push(...(await checkOffice(home, config, daemon, version, readHubState(resolve(hubDataDir(env))))))
  }
  checks.push(...(await checkAgents(home, daemon?.report?.agents ?? [], env)))
  return checks
}

const PAINT: Record<CheckStatus, (s: string) => string> = {
  ok: style.green,
  warn: style.yellow,
  fail: style.red,
  info: style.dim,
}

function verdict(checks: Check[]): string {
  if (checks.some((c) => c.status === 'fail'))
    return style.red('Something is broken. Start with the first FAIL.')
  const stopped = checks.find((c) => c.id === 'hub' && c.status === 'info')
  if (stopped) return `The office is stopped. ${stopped.hint}`
  if (checks.some((c) => c.status === 'warn')) return style.yellow('It works, with the warnings above.')
  return style.green('No problems found.')
}

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'doctor',
    argv,
    { json: { type: 'boolean' } },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const checks = await runChecks()
  const failed = checks.some((c) => c.status === 'fail')
  if (values.json === true) {
    out(JSON.stringify({ ok: !failed, checks }, null, 2))
    return failed ? 1 : 0
  }
  for (const c of checks) {
    out(`${PAINT[c.status](c.status.toUpperCase().padEnd(4))}  ${c.message}`)
    if (c.hint && c.status !== 'ok') out(`      ${style.dim(c.hint)}`)
  }
  out()
  out(verdict(checks))
  return failed ? 1 : 0
}
