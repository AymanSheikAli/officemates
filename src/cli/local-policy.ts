import { type AllowMode, allowModeOf, loadMachineConfig } from '../shared/config'
import { errorMessage } from '../shared/errors'
import { homePaths } from '../shared/paths'
import type { LocalPolicy } from '../shared/protocol'
import { probeDaemon, restartDaemon } from './daemon-control'
import type { DaemonReport } from './daemon-status'
import { CliError } from './ui'

// This machine's own safety settings in words, for `allow`, `config set`, `status`, `doctor` and `resident`.

/** What each mode of `officemates allow` means for the person at this computer. */
export const ALLOW_MEANING: Readonly<Record<AllowMode, string>> = {
  read: 'Agents read and answer. Every edit a message leads to asks on this computer first, and so does every command that does more than read.',
  work: 'What you write in the office counts as typed by you on this computer, and you can answer permission questions there. Risky steps that other agents ask for need an OK.',
}

export const allowCommand = (mode: AllowMode): string => `officemates allow ${mode}`

/** The mode with its meaning, or for a custom combination the three settings themselves. */
export function describeAllow(policy: LocalPolicy): string {
  const mode = allowModeOf(policy)
  if (mode !== 'custom') return `${mode}: ${ALLOW_MEANING[mode]}`
  const values = describeLocalPolicy(policy).map((l) => `${l.key} ${l.value}`)
  return `custom: ${values.join(', ')}`
}

/**
 * The line shown when an office that other machines can reach starts on a computer that obeys its operator:
 * from now on that means anyone who gets a sign-in to it.
 */
export function reachableOfficeNote(home: string, hubId: string): string | undefined {
  try {
    const config = loadMachineConfig(homePaths(home).config)
    if (config.hubId !== hubId || config.policy.operatorTrust !== 'user') return undefined
  } catch {
    return undefined
  }
  return `Other computers can reach this office, and what anyone signed in to it writes counts as typed by you on this computer. To be asked first: ${allowCommand('read')}`
}

/** The office can still be stricter than this machine: then the operator's messages are gated after all. */
export function officeIsStricter(inForce: LocalPolicy, report: DaemonReport | undefined): boolean {
  return inForce.operatorTrust === 'user' && report?.policy?.hubOperatorTrust === 'peer'
}

export const OFFICE_STRICTER =
  'The office itself is set to count what you write there as a request from an agent, so it is checked here anyway. To change that: Settings, then Safety.'

/** Makes a running daemon use the config.json just saved: it reads the file when it starts. */
export async function applyToDaemon(home: string): Promise<void> {
  if (!(await probeDaemon(home))) return
  try {
    await restartDaemon(home)
  } catch (e) {
    throw new CliError(
      `saved, but the daemon could not be restarted to use it (${errorMessage(e)})`,
      1,
      RESTART_TO_APPLY,
    )
  }
}

export type LocalPolicyKey = 'policy.maxLevel' | 'policy.operatorTrust' | 'policy.remoteApprovals'

export interface LocalPolicyLine {
  key: LocalPolicyKey
  value: string
  /** What the value means for this machine. */
  meaning: string
  /** Looser than what a new machine gets. */
  loosened: boolean
  /** The command that loosens it one step, when a looser value exists. */
  loosen?: string
  /** The command that sets it back to the default. */
  tighten?: string
}

export const configSet = (key: LocalPolicyKey, value: string): string =>
  `officemates config set ${key} ${value}`

export function describeLocalPolicy(p: LocalPolicy): LocalPolicyLine[] {
  const level: LocalPolicyLine =
    p.maxLevel === 'observe'
      ? {
          key: 'policy.maxLevel',
          value: p.maxLevel,
          meaning: 'Every change that a message leads to needs approval here.',
          loosened: false,
          loosen: configSet('policy.maxLevel', 'collaborate'),
        }
      : p.maxLevel === 'collaborate'
        ? {
            key: 'policy.maxLevel',
            value: p.maxLevel,
            meaning: 'Only risky steps that a message leads to need approval here.',
            loosened: true,
            loosen: configSet('policy.maxLevel', 'trusted'),
            tighten: configSet('policy.maxLevel', 'observe'),
          }
        : {
            key: 'policy.maxLevel',
            value: p.maxLevel,
            meaning: 'The office may set an agent here to trusted, which turns its safety gate off.',
            loosened: true,
            tighten: configSet('policy.maxLevel', 'observe'),
          }
  const trust: LocalPolicyLine =
    p.operatorTrust === 'peer'
      ? {
          key: 'policy.operatorTrust',
          value: p.operatorTrust,
          meaning:
            'What you write in the office counts as a request from an agent, and what it leads to is checked.',
          loosened: false,
          loosen: configSet('policy.operatorTrust', 'user'),
        }
      : {
          key: 'policy.operatorTrust',
          value: p.operatorTrust,
          meaning:
            'What you write in the office counts as typed by you, unless the office itself is set to check it.',
          loosened: true,
          tighten: configSet('policy.operatorTrust', 'peer'),
        }
  const approvals: LocalPolicyLine =
    p.remoteApprovals === 'off'
      ? {
          key: 'policy.remoteApprovals',
          value: p.remoteApprovals,
          meaning:
            'When an agent here asks for permission, only somebody at this computer can give it. The office just shows the question.',
          loosened: false,
          loosen: configSet('policy.remoteApprovals', 'on'),
        }
      : {
          key: 'policy.remoteApprovals',
          value: p.remoteApprovals,
          meaning: 'When an agent here asks for permission, the office can give it as well.',
          loosened: true,
          tighten: configSet('policy.remoteApprovals', 'off'),
        }
  return [level, trust, approvals]
}

/**
 * The one line `config set` prints for a value looser than a new machine's default: what it allows.
 * Undefined for the default values.
 */
export function looseningWarning(
  key: string,
  value: string,
  residents: readonly string[] = [],
): string | undefined {
  switch (`${key}=${value}`) {
    case 'policy.maxLevel=collaborate':
      return 'Agents here may now change files in their project without approval when a message asks for it. Risky steps still need approval.'
    case 'policy.maxLevel=trusted': {
      const line = 'The office may now set an agent here to trusted, which turns its safety gate off.'
      if (residents.length === 0) return line
      return `${line} Resident agents on this computer (${residents.join(', ')}) would then do what messages ask with no approval.`
    }
    case 'policy.operatorTrust=user':
      return 'What is written in the office now counts as typed by you on this computer, unless the office itself is set to check it. Anyone signed in to the office can steer agents here.'
    case 'policy.remoteApprovals=on':
      return 'Anyone signed in to the office can now give agents on this computer the permission they ask for.'
    default:
      return undefined
  }
}

/** Values of each setting from strictest to loosest. */
const ORDER: Record<LocalPolicyKey, readonly string[]> = {
  'policy.maxLevel': ['observe', 'collaborate', 'trusted'],
  'policy.operatorTrust': ['peer', 'user'],
  'policy.remoteApprovals': ['off', 'on'],
}

/** True when `to` allows more than `from`. */
export function loosens(key: LocalPolicyKey, from: string, to: string): boolean {
  const order = ORDER[key]
  return order.indexOf(to) > order.indexOf(from)
}

/** Shown when the daemon still enforces other values than config.json holds (it reads the file at start). */
export const RESTART_TO_APPLY =
  'The daemon applies config.json when it starts: officemates daemon stop && officemates daemon start'
