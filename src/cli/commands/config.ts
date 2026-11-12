import { existsSync } from 'node:fs'
import { loadMachineConfig, type MachineConfig, saveMachineConfig } from '../../shared/config'
import { homePaths, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { probeDaemon } from '../daemon-control'
import { CliError, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates config get [key]
       officemates config set <key> <value>

Machine settings (in ~/.officemates/config.json):
  policy.maxLevel   observe | collaborate | trusted   the most any agent here may be trusted by the
                                                      hub (default collaborate; the hub can only lower it)
  shareActivity     full | kind-only | off            how much tool detail the office sees (default full)
  autoJoin          all | marked                      which sessions join: all, or only projects with a
                                                      .officemates.json file (default all)
Read-only: hubUrl, hubId, hubName, deviceId, name, pairedAt, insecure`

const SETTABLE: Record<string, readonly string[]> = {
  'policy.maxLevel': ['observe', 'collaborate', 'trusted'],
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
      'this machine has not joined a hub yet',
      1,
      'Run: officemates join <hub-url> <invite-code>',
    )
  }
  try {
    return loadMachineConfig(path)
  } catch (e) {
    throw new CliError(`${tildify(path)} is not valid: ${e instanceof Error ? e.message : String(e)}`)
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
    if (key === 'policy.maxLevel')
      config.policy = { ...config.policy, maxLevel: value as MachineConfig['policy']['maxLevel'] }
    else if (key === 'shareActivity') config.shareActivity = value as MachineConfig['shareActivity']
    else if (key === 'autoJoin') config.autoJoin = value as MachineConfig['autoJoin']
    saveMachineConfig(path, config)
    out(`${key} = ${value}`)
    if (await probeDaemon(home)) {
      out(
        style.dim(
          'The daemon applies it after a restart: officemates daemon stop && officemates daemon start',
        ),
      )
    }
    return 0
  }
  throw new UsageError(`unknown config action '${action}' (use get or set)`, 'config')
}
