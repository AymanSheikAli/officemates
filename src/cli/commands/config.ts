import { existsSync } from 'node:fs'
import { listResidentStates } from '../../resident/state'
import { loadMachineConfig, type MachineConfig, saveMachineConfig } from '../../shared/config'
import { homePaths, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { applyToDaemon, type LocalPolicyKey, looseningWarning, loosens } from '../local-policy'
import { CliError, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates config get [key] [--json]
       officemates config set <key> <value>

Settings of this computer (in ~/.officemates/config.json). The policy.* settings protect it: the office
cannot loosen them, and each defaults to the strict value. \`officemates allow\` sets the three together.
  policy.maxLevel         observe | collaborate | trusted   the most the office may trust an agent here
                                                            (default observe; the office can lower it)
  policy.operatorTrust    peer | user                       peer (default): what you write in the office is
                                                            checked like a request from an agent. user: it
                                                            counts as typed by you, unless the office itself is
                                                            set to check it
  policy.remoteApprovals  off | on                          off (default): what agents ask permission for is
                                                            answered on this computer, in their window or with
                                                            \`officemates approvals\`. on: in the office, too
  shareActivity           full | kind-only | off            how much tool detail the office sees (default full)
  autoJoin                all | marked                      which sessions join: all, or only projects with a
                                                            .officemates.json file (default all)
Read-only: hubUrl, hubId, hubName, deviceId, name, pairedAt, insecure`

const SETTABLE: Record<string, readonly string[]> = {
  'policy.maxLevel': ['observe', 'collaborate', 'trusted'],
  'policy.operatorTrust': ['peer', 'user'],
  'policy.remoteApprovals': ['off', 'on'],
  shareActivity: ['full', 'kind-only', 'off'],
  autoJoin: ['all', 'marked'],
}

function getKey(config: MachineConfig, key: string): unknown {
  let cur: unknown = config
  for (const part of key.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function load(path: string): MachineConfig {
  if (!existsSync(path)) {
    throw new CliError(
      'this computer has not joined an office yet',
      1,
      'Run: officemates join <address> <code>',
    )
  }
  try {
    return loadMachineConfig(path)
  } catch (e) {
    throw new CliError(`${tildify(path)} is not valid: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function isPolicyKey(key: string): key is LocalPolicyKey {
  return key === 'policy.maxLevel' || key === 'policy.operatorTrust' || key === 'policy.remoteApprovals'
}

/** Names of the resident agents set up on this machine (running or not). */
function residentNames(home: string): string[] {
  try {
    return listResidentStates(home).map((r) => r.name)
  } catch {
    return []
  }
}

export async function run(argv: string[]): Promise<number> {
  const { positionals, help, values } = parseCommandArgs(
    'config',
    argv,
    { json: { type: 'boolean' } },
    { maxPositionals: 3 },
  )
  if (help || positionals.length === 0) {
    out(HELP)
    return help ? 0 : 2
  }
  const [action, key, value] = positionals
  const home = officematesHome()
  const path = homePaths(home).config
  if (action === 'get') {
    const config = load(path)
    if (!key) {
      out(JSON.stringify(config, null, 2))
      return 0
    }
    const v = getKey(config, key)
    if (v === undefined) throw new UsageError(`unknown key '${key}'`, 'config')
    out(values.json === true || typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v))
    return 0
  }
  if (action === 'set') {
    if (!key || value === undefined) throw new UsageError('config set needs a key and a value', 'config')
    const allowed = SETTABLE[key]
    if (!allowed) {
      throw new UsageError(
        `'${key}' cannot be set here (settable: ${Object.keys(SETTABLE).join(', ')})`,
        'config',
      )
    }
    if (!allowed.includes(value))
      throw new UsageError(`${key} must be one of: ${allowed.join(', ')}`, 'config')
    const config = load(path)
    let warning: string | undefined
    if (isPolicyKey(key)) {
      const field = key.slice('policy.'.length) as keyof MachineConfig['policy']
      const before = config.policy[field]
      config.policy = { ...config.policy, [field]: value }
      if (loosens(key, before, value)) warning = looseningWarning(key, value, residentNames(home))
    } else if (key === 'shareActivity') config.shareActivity = value as MachineConfig['shareActivity']
    else if (key === 'autoJoin') config.autoJoin = value as MachineConfig['autoJoin']
    saveMachineConfig(path, config)
    out(`${key} = ${value}`)
    if (warning) out(style.yellow(`Warning: ${warning}`))
    await applyToDaemon(home)
    return 0
  }
  throw new UsageError(`unknown config action '${action}' (use get or set)`, 'config')
}
