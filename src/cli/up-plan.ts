import { loadMachineConfig, type MachineConfig } from '../shared/config'
import { errorMessage } from '../shared/errors'
import { homePaths } from '../shared/paths'
import { claudeInstall, needsSetup } from './claude-install'
import { isJoined } from './daemon-control'
import { claudeBin } from './detect'
import { type LiveHub, officeIdIn, probeHub } from './hub-control'
import { isLocalOnly, readHubState } from './hub-state'
import { allowCommand } from './local-policy'
import { CliError, style, tildify } from './ui'

// What `officemates up` finds on this computer, what it would do about it, and how it says so beforehand.

export interface Situation {
  home: string
  dataDir: string
  /** The office this computer joined, wherever it is. */
  machine?: MachineConfig
  /** --force: it joins the office on this computer with a new key, whatever it joined before. */
  startsOver: boolean
  /** The office it leaves when it starts over. */
  leaves?: MachineConfig
  /** The hub of this computer, when it runs. */
  hub?: LiveHub
  /** The office kept on this computer, running or not. */
  officeId?: string
}

function readMachine(home: string): MachineConfig | undefined {
  if (!isJoined(home)) return undefined
  const path = homePaths(home).config
  try {
    return loadMachineConfig(path)
  } catch (e) {
    throw new CliError(
      `${tildify(path)} cannot be read (${errorMessage(e)})`,
      1,
      'To join again with new settings: officemates up --force',
    )
  }
}

/** Like readMachine, for somebody who starts over: broken settings are no obstacle then. */
function readMachineToLeave(home: string): MachineConfig | undefined {
  try {
    return readMachine(home)
  } catch {
    return undefined
  }
}

/** Whether the computer joined since this command was started: then another one that ran beside it did it. */
const joinedMeanwhile = ({ pairedAt }: MachineConfig): boolean =>
  pairedAt >= performance.timeOrigin && pairedAt <= Date.now()

/** What is there now. Two commands with `force` at the same time start over once. */
export async function inspect(home: string, dataDir: string, force: boolean): Promise<Situation> {
  const joined = force ? readMachineToLeave(home) : readMachine(home)
  const hub = await probeHub(dataDir)
  const officeId = hub?.hubId ?? (await officeIdIn(dataDir))
  const startsOver = force && !(joined && joined.hubId === officeId && joinedMeanwhile(joined))
  return {
    home,
    dataDir,
    startsOver,
    ...(joined && !startsOver ? { machine: joined } : {}),
    ...(joined && startsOver ? { leaves: joined } : {}),
    ...(hub ? { hub } : {}),
    ...(officeId ? { officeId } : {}),
  }
}

export interface Plan {
  /** This computer still has to join; that makes it a first run, which asks before it changes anything. */
  joins: boolean
  startsHub: boolean
  /** Path of the claude executable to connect. */
  claude?: string
  /** Only this computer can reach the office, so whoever writes in it is whoever sits here. */
  localOnly: boolean
}

export function planFor(s: Situation, noSetup: boolean): Plan {
  const joins = !s.machine
  const claude = joins && !noSetup ? claudeBin() : undefined
  const saved = s.hub?.state ?? readHubState(s.dataDir)
  return {
    joins,
    startsHub: !s.hub,
    localOnly: !saved || isLocalOnly(saved),
    ...(claude && needsSetup(claudeInstall(s.home)) ? { claude } : {}),
  }
}

/** What is left of the steps the person agreed to; a step they did not see is not taken. */
export function stillToDo(now: Plan, agreed: Plan): Plan {
  if (now.joins && !agreed.joins)
    throw new CliError('this computer left its office just now', 1, 'Run it again: officemates up')
  const { claude, ...steps } = now
  return {
    ...steps,
    localOnly: now.localOnly && agreed.localOnly,
    ...(claude && agreed.claude ? { claude } : {}),
  }
}

/** What will happen, in the order it happens, and how to take each step back. */
export function describePlan(s: Situation, plan: Plan): string {
  const steps: [what: string, undo: string][] = []
  if (plan.startsHub) {
    steps.push([
      plan.localOnly
        ? 'Start the office on this computer. Only this computer can reach it.'
        : 'Start the office on this computer, at the address it had before.',
      `officemates down, then delete ${tildify(s.dataDir)}`,
    ])
  }
  if (s.leaves && s.leaves.hubId !== s.officeId) {
    steps.push([
      `Connect this computer to the office. It leaves the one at ${s.leaves.hubUrl}.`,
      `officemates join ${s.leaves.hubUrl} <code> --force, with a new code from there`,
    ])
  } else {
    steps.push(['Connect this computer to the office.', `officemates down, then delete ${tildify(s.home)}`])
  }
  if (plan.claude) {
    steps.push([
      'Add Officemates to Claude Code for every session: hooks, permission rules, an MCP server.',
      'officemates uninstall claude (before you delete anything)',
    ])
  }
  if (plan.localOnly) {
    steps.push([
      'Let you work with the agents on this computer from the office: what you write there counts as typed by you.',
      allowCommand('read'),
    ])
  }
  const lines = steps.map(([what, undo], i) => `  ${i + 1}. ${what}\n     ${style.dim(`Undo: ${undo}`)}`)
  return ['Officemates puts your coding agents in one chat. It will now:', '', ...lines].join('\n')
}
