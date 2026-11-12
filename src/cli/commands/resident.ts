import { join, resolve } from 'node:path'
import { sanitizeName } from '../../shared/ids'
import { createLogger } from '../../shared/log'
import { officematesHome } from '../../shared/paths'
import { intOption, numberOption, parseCommandArgs } from '../args'
import { isJoined } from '../daemon-control'
import { claudeBin } from '../detect'
import { CliError, err, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates resident --name <name> [options]

Runs an always-on Claude Code agent (for servers) that wakes up when colleagues message it, does the
work its role covers and answers through the hub. It keeps one conversation and resumes it after a
restart. Risky actions wait for your approval in the office.

Options:
  --name <name>            the agent's name in the office (required)
  --cwd <dir>              the project it works in (default: the current directory)
  --role <text>            what it is responsible for, e.g. "Owns the Orders API"
  --model <model>          Claude model (default: Claude Code's default)
  --max-budget-usd <n>     stop spending after this many dollars per run (recommended)
  --max-turns <n>          cap on agent turns per message
  --permission-mode <mode> Claude Code permission mode (default: manual; approvals go to the office)
  --new-session            start a new conversation instead of resuming the saved one
  --once                   handle one batch of messages, then exit

It uses your own claude login. For always-on servers, an ANTHROPIC_API_KEY is the recommended way to
authenticate claude (see the docs).`

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'resident',
    argv,
    {
      name: { type: 'string' },
      cwd: { type: 'string' },
      role: { type: 'string' },
      model: { type: 'string' },
      'max-budget-usd': { type: 'string' },
      'max-turns': { type: 'string' },
      'permission-mode': { type: 'string' },
      'new-session': { type: 'boolean' },
      once: { type: 'boolean' },
    },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  if (!values.name) throw new UsageError('--name is required', 'resident')
  const name = sanitizeName(values.name, '')
  if (!name)
    throw new UsageError(`'${values.name}' is not a usable name (letters, digits, . _ -)`, 'resident')
  const maxBudgetUsd = numberOption('resident', 'max-budget-usd', values['max-budget-usd'], 0.01)
  const maxTurns = intOption('resident', 'max-turns', values['max-turns'], 1, 10_000)
  const home = officematesHome()
  if (!isJoined(home)) {
    throw new CliError(
      'this machine has not joined a hub yet',
      1,
      'Run: officemates join <hub-url> <invite-code>',
    )
  }
  const bin = claudeBin()
  if (!bin)
    throw new CliError('Claude Code (claude) was not found on PATH', 1, 'Install it on this machine first.')
  const cwd = resolve(values.cwd ?? process.cwd())
  const { ResidentRunner } = await import('../../resident/runner')
  const { residentDir } = await import('../../resident/state')
  const log = createLogger(`resident:${name}`, { file: join(residentDir(home, name), 'resident.log') })
  const runner = new ResidentRunner({
    home,
    name,
    cwd,
    claudeBin: bin,
    log,
    ...(values.role ? { role: values.role } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(values['permission-mode'] ? { permissionMode: values['permission-mode'] } : {}),
    newSession: values['new-session'] === true,
    once: values.once === true,
  })
  const onSignal = (sig: string) => {
    err(`Stopping resident ${name} (${sig})...`)
    void runner.stop(sig)
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => onSignal(sig))
  out(`${style.bold(`Resident ${name}`)} works in ${tildify(cwd)} and wakes up when colleagues message it.`)
  if (!process.env.ANTHROPIC_API_KEY) {
    out(style.dim('It uses your claude login. For always-on servers an ANTHROPIC_API_KEY is recommended.'))
  }
  out(style.dim(`Log: ${tildify(join(residentDir(home, name), 'resident.log'))}   Stop with Ctrl-C.`))
  try {
    await runner.run()
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e))
  }
  return 0
}
