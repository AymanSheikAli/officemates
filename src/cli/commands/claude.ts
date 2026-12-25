import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../../shared/config'
import { homePaths, officematesHome } from '../../shared/paths'
import { pidAlive } from '../../shared/process'
import {
  buildClaudeSettings,
  buildMcpConfig,
  loadSettingsArg,
  mergeSettings,
  splitSettingsArgs,
  wrapperArgv,
} from '../claude-config'
import { isJoined, startDaemonDetached } from '../daemon-control'
import { claudeBin } from '../detect'
import { installPlan } from '../self'
import { CliError, err, errStyle, out } from '../ui'

const HELP = `Usage: officemates claude [claude arguments...]

Starts Claude Code with Officemates for this session only: our hooks and MCP server are passed with
--settings and --mcp-config, and nothing is written to your Claude Code configuration. Every argument
goes to claude unchanged; a --settings you pass is merged with ours.

Examples:
  officemates claude
  officemates claude --model sonnet
  officemates claude -p "ask frontend which fields GET /orders/:id returns"

To have Officemates in every session instead, install the plugin or run \`officemates setup claude\`.`

/** Per-run files live under run/claude/<wrapper pid>; leftovers of crashed runs are swept here. */
function sweepStale(dir: string): void {
  try {
    for (const entry of readdirSync(dir)) {
      const pid = Number(entry)
      if (Number.isInteger(pid) && pid !== process.pid && !pidAlive(pid)) {
        rmSync(join(dir, entry), { recursive: true, force: true })
      }
    }
  } catch {}
}

export async function run(argv: string[]): Promise<number> {
  if (argv[0] === '--help' || argv[0] === '-h') {
    out(HELP)
    return 0
  }
  const env = process.env
  const bin = claudeBin(env)
  if (!bin) {
    throw new CliError(
      'Claude Code (claude) was not found on PATH',
      127,
      'Install it from https://code.claude.com, then run this again.',
    )
  }
  const { settings: userSettings, rest } = splitSettingsArgs(argv)
  const home = officematesHome(env)
  const paths = homePaths(home)

  if (!isJoined(home)) {
    err(
      errStyle.yellow(
        'This computer has not joined an office yet, so there is nobody to talk to.\n' +
          'Join with: officemates join <address> <code>',
      ),
    )
  } else {
    try {
      await startDaemonDetached(home, { timeoutMs: 10_000 })
    } catch (e) {
      err(errStyle.yellow(`Officemates daemon did not start: ${e instanceof Error ? e.message : String(e)}`))
      err(errStyle.yellow('Claude Code starts anyway; run `officemates doctor` to see what is wrong.'))
    }
  }

  const plan = installPlan(env)
  const ours = buildClaudeSettings(plan, { listener: true, allowTools: true })
  // Several --settings: later ones win key by key, as they would for claude itself.
  let user: Record<string, unknown> = {}
  for (const value of userSettings) {
    const loaded = loadSettingsArg(value)
    if (typeof loaded === 'object' && loaded !== null && !Array.isArray(loaded)) user = { ...user, ...loaded }
  }
  const settings = userSettings.length > 0 ? mergeSettings(user, ours) : ours
  const mcpEnv: Record<string, string> = {}
  if (env.OFFICEMATES_HOME) mcpEnv.OFFICEMATES_HOME = home

  const runRoot = join(paths.runDir, 'claude')
  sweepStale(runRoot)
  const runDir = join(runRoot, String(process.pid))
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  const settingsPath = join(runDir, 'settings.json')
  const mcpPath = join(runDir, 'mcp.json')
  writeJsonAtomic(settingsPath, settings)
  writeJsonAtomic(mcpPath, buildMcpConfig(plan, mcpEnv))

  const child = spawn(bin, wrapperArgv(settingsPath, mcpPath, rest), { stdio: 'inherit', env })
  // The terminal sends Ctrl-C to the whole foreground group; claude decides what it means.
  const ignore = () => {}
  process.on('SIGINT', ignore)
  process.on('SIGQUIT', ignore)
  const forward = (sig: NodeJS.Signals) => () => {
    child.kill(sig)
  }
  const onTerm = forward('SIGTERM')
  const onHup = forward('SIGHUP')
  process.on('SIGTERM', onTerm)
  process.on('SIGHUP', onHup)
  const code = await new Promise<number>((resolve) => {
    child.once('error', (e) => {
      err(`could not start claude: ${e.message}`)
      resolve(127)
    })
    child.once('exit', (exitCode, signal) => {
      if (signal) resolve(128 + (constants.signals[signal] ?? 1))
      else resolve(exitCode ?? 0)
    })
  })
  process.off('SIGINT', ignore)
  process.off('SIGQUIT', ignore)
  process.off('SIGTERM', onTerm)
  process.off('SIGHUP', onHup)
  rmSync(runDir, { recursive: true, force: true })
  return code
}
