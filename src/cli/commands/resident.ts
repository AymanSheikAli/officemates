import { join, resolve } from 'node:path'
import { loadMachineConfig } from '../../shared/config'
import { sanitizeName } from '../../shared/ids'
import { createLogger } from '../../shared/log'
import { homePaths, officematesHome } from '../../shared/paths'
import type { LocalPolicy } from '../../shared/protocol'
import { intOption, numberOption, parseCommandArgs } from '../args'
import { isJoined, probeDaemon } from '../daemon-control'
import { readDaemon } from '../daemon-status'
import { claudeBin } from '../detect'
import { configSet, describeLocalPolicy } from '../local-policy'
import { readStopMarker, STOP_COMMAND } from '../stop-marker'
import { CliError, err, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates resident --name <name> [options]

Runs a Claude Code agent without a terminal, for example on a server. It wakes up when somebody writes to
it, does the work, answers in the chat and goes back to sleep. It keeps one conversation, also over a
restart. What needs permission waits for you: on this computer with \`officemates approvals\`, and in the
office as well after \`officemates allow work\`.

Options:
  --name <name>            the agent's name in the office (required)
  --cwd <dir>              the project it works in (default: the current directory)
  --role <text>            what it is responsible for, e.g. "Owns the Orders API"
  --model <model>          Claude model (default: Claude Code's default)
  --max-budget-usd <n>     stop spending after this many dollars per run (recommended)
  --max-turns <n>          limit the steps it takes for one message
  --permission-mode <mode> Claude Code permission mode (default: manual, whatever your settings say).
                           bypassPermissions also needs --allow-bypass-permissions
  --env <NAME>             pass this variable from your environment on to claude (repeatable). Otherwise
                           claude gets only what it needs to run and to sign in
  --new-session            start a new conversation instead of resuming the saved one
  --once                   handle the messages that are there, then exit

It uses your own claude login. For always-on servers, an ANTHROPIC_API_KEY or an apiKeyHelper in Claude
Code's settings is the recommended way to authenticate claude (see the docs).`

/** The settings the daemon enforces, or config.json's when no daemon runs yet (it reads them at start). */
async function settingsInForce(home: string): Promise<LocalPolicy | undefined> {
  const enforced = (await readDaemon(home))?.report?.localPolicy
  if (enforced) return enforced
  try {
    return loadMachineConfig(homePaths(home).config).policy
  } catch {
    return undefined
  }
}

/** What protects this machine while the resident runs, and the command that loosens each setting. */
export function safetyNotes(policy: LocalPolicy, permissionMode: string | undefined): string[] {
  const lines = ['Safety settings of this computer (every turn of a resident counts as led by a message):']
  for (const l of describeLocalPolicy(policy)) {
    lines.push(`  ${l.key} ${l.loosened ? style.yellow(l.value) : l.value}: ${l.meaning}`)
    if (l.loosen) lines.push(style.dim(`    Loosen: ${l.loosen}`))
  }
  if (policy.maxLevel === 'trusted') {
    lines.push(
      style.yellow(
        `Warning: policy.maxLevel is trusted. If the office sets this resident to trusted, it does what messages ask with no approval at all. Tighten: ${configSet('policy.maxLevel', 'collaborate')}`,
      ),
    )
  }
  const mode = permissionMode?.trim()
  if (mode === 'acceptEdits' || mode === 'auto') {
    lines.push(
      style.yellow(
        `Warning: with --permission-mode ${mode}, Claude Code lets some actions run without asking. If the Officemates gate stops (for example when its MCP server dies), those run unchecked.`,
      ),
    )
  }
  return lines
}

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
      'allow-bypass-permissions': { type: 'boolean' },
      env: { type: 'string', multiple: true },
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
  const permissionMode = values['permission-mode']
  const { BYPASS_REFUSED, isBypassMode } = await import('../../resident/runner')
  const allowBypass = values['allow-bypass-permissions'] === true
  if (isBypassMode(permissionMode) && !allowBypass) {
    throw new CliError(
      `${BYPASS_REFUSED}.`,
      1,
      `Use the default mode, or run it anyway: officemates resident --name ${name} --permission-mode bypassPermissions --allow-bypass-permissions`,
    )
  }
  const { ENV_NAME } = await import('../../resident/env')
  const passEnv = values.env ?? []
  for (const n of passEnv) {
    if (!ENV_NAME.test(n))
      throw new UsageError(
        `--env takes a variable name, not '${n}' (claude gets its value from your environment)`,
        'resident',
      )
  }
  const home = officematesHome()
  if (!isJoined(home)) {
    throw new CliError(
      'this computer has not joined an office yet',
      1,
      'Run: officemates join <address> <code>',
    )
  }
  const stopped = readStopMarker(home)
  if (stopped && !(await probeDaemon(home))) {
    throw new CliError(
      `the daemon was stopped with \`${stopped.by}\`, so a resident would not reach the office`,
      1,
      `Start it first: ${STOP_COMMAND}`,
    )
  }
  const bin = claudeBin()
  if (!bin)
    throw new CliError('Claude Code (claude) was not found on PATH', 1, 'Install it on this computer first.')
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
    ...(permissionMode ? { permissionMode } : {}),
    ...(allowBypass ? { allowBypassPermissions: true } : {}),
    ...(passEnv.length > 0 ? { passEnv } : {}),
    newSession: values['new-session'] === true,
    once: values.once === true,
  })
  const onSignal = (sig: string) => {
    err(`Stopping resident ${name} (${sig})...`)
    void runner.stop(sig)
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => onSignal(sig))
  out(`${style.bold(`Resident ${name}`)} works in ${tildify(cwd)} and wakes up when somebody writes to it.`)
  const policy = await settingsInForce(home)
  if (policy) for (const line of safetyNotes(policy, permissionMode)) out(line)
  if (isBypassMode(permissionMode)) {
    out(style.yellow(`Warning: ${BYPASS_REFUSED}. You allowed it with --allow-bypass-permissions.`))
  }
  const dropped = runner.droppedEnv()
  if (dropped.length > 0) {
    out(
      style.dim(
        `claude gets only the variables it needs: ${dropped.length} of yours stay behind. Pass one on with --env NAME.`,
      ),
    )
    log.debug('variables not passed to claude', { names: dropped })
  }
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
