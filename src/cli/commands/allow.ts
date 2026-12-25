import {
  ALLOW_POLICIES,
  type AllowMode,
  allowModeOf,
  loadMachineConfig,
  type MachineConfig,
  samePolicy,
  saveMachineConfig,
} from '../../shared/config'
import { errorMessage } from '../../shared/errors'
import { homePaths, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { isJoined } from '../daemon-control'
import { readDaemon } from '../daemon-status'
import {
  ALLOW_MEANING,
  allowCommand,
  applyToDaemon,
  describeAllow,
  OFFICE_STRICTER,
  officeIsStricter,
  RESTART_TO_APPLY,
} from '../local-policy'
import { CliError, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates allow [read|work]

Shows or sets what messages from the office may do on this computer. Open agent sessions follow the change
at once. The office itself cannot loosen it.

  read    ${ALLOW_MEANING.read}
  work    ${ALLOW_MEANING.work}

It sets three values together: policy.maxLevel, policy.operatorTrust and policy.remoteApprovals. To set one
alone: officemates config --help`

const MODES: readonly AllowMode[] = ['read', 'work']

export function parseAllowMode(value: string, command: string): AllowMode {
  const mode = MODES.find((m) => m === value.toLowerCase())
  if (!mode) throw new UsageError(`'${value}' is not a choice (use read or work)`, command)
  return mode
}

function loadConfig(home: string): MachineConfig {
  if (!isJoined(home)) {
    throw new CliError(
      'this computer has not joined an office yet',
      1,
      'Run: officemates up   (or officemates join <address> <code> for an office elsewhere)',
    )
  }
  const path = homePaths(home).config
  try {
    return loadMachineConfig(path)
  } catch (e) {
    throw new CliError(`${tildify(path)} is not valid: ${errorMessage(e)}`)
  }
}

async function show(home: string, config: MachineConfig): Promise<void> {
  const report = (await readDaemon(home))?.report
  const inForce = report?.localPolicy ?? config.policy
  out(describeAllow(inForce))
  if (!samePolicy(inForce, config.policy)) {
    out(style.yellow(`config.json says otherwise: ${describeAllow(config.policy)}`))
    out(style.yellow(RESTART_TO_APPLY))
  }
  if (officeIsStricter(inForce, report)) out(style.yellow(OFFICE_STRICTER))
  const mode = allowModeOf(inForce)
  out()
  for (const other of MODES.filter((m) => m !== mode)) out(style.dim(`To change it: ${allowCommand(other)}`))
}

export async function run(argv: string[]): Promise<number> {
  const { positionals, help } = parseCommandArgs('allow', argv, {}, { maxPositionals: 1 })
  if (help) {
    out(HELP)
    return 0
  }
  const home = officematesHome()
  const [wanted] = positionals
  const mode = wanted === undefined ? undefined : parseAllowMode(wanted, 'allow')
  const config = loadConfig(home)
  if (!mode) {
    await show(home, config)
    return 0
  }
  saveMachineConfig(homePaths(home).config, { ...config, policy: { ...ALLOW_POLICIES[mode] } })
  await applyToDaemon(home)
  out(`${style.green('Set.')} ${describeAllow(ALLOW_POLICIES[mode])}`)
  if (mode === 'work') {
    out(
      `What anyone signed in to '${config.hubName ?? config.hubUrl}' writes counts as typed by you. To go back: ${allowCommand('read')}`,
    )
  }
  return 0
}
