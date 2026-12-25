import { resolve } from 'node:path'
import { openBrowser } from '../../demo/open'
import { ALLOW_POLICIES, type MachineConfig, saveMachineConfig } from '../../shared/config'
import { errorMessage } from '../../shared/errors'
import { DEFAULTS } from '../../shared/limits'
import { silentLogger } from '../../shared/log'
import { homePaths, hubDataDir, officematesHome } from '../../shared/paths'
import { VERSION } from '../../shared/version'
import { intOption, parseCommandArgs } from '../args'
import { claudeInstall, isConnected, needsSetup } from '../claude-install'
import { probeDaemon, restartDaemon, startDaemonDetached } from '../daemon-control'
import type { LinkState } from '../daemon-status'
import { claudeBin } from '../detect'
import { hubIdAt, type LiveHub } from '../hub-control'
import { type HubRunState, hubLoginBase, isLocalOnly } from '../hub-state'
import { bringUpHub } from '../local-hub'
import { allowCommand } from '../local-policy'
import { connectClaudeRow, joinAndStart, linkRow, nextSteps, row, SEE_WHY } from '../onboarding'
import { makePrivate } from '../private-folder'
import { otherSetupDone, withSetupLock } from '../setup-lock'
import { clearStopMarker } from '../stop-marker'
import { CliError, confirm, isInteractive, out, style } from '../ui'
import {
  describePlan,
  inspect,
  inspectAgain,
  type Plan,
  planFor,
  type Situation,
  stillToDo,
} from '../up-plan'

const HELP = `Usage: officemates up [options]
       officemates            (the same)

Opens your office. The first time it sets everything up: it starts the office on this computer, joins this
computer to it and connects Claude Code. It lists the steps and asks before it changes anything. After that
it starts whatever is not running, and after an update of Officemates it brings everything to the new version.
On a computer that joined an office elsewhere it starts the daemon and says where that office is.

Options:
  --yes          do not ask
  --no-open      print the sign-in link without opening the browser
  --no-setup     leave Claude Code alone
  --port <n>     port for the office (default ${DEFAULTS.HUB_PORT}, or the next free one)
  --force        start over: join the office on this computer with a new key, and leave the one it is in

Stop it with: officemates down`

const INVITE_TTL_MS = 5 * 60_000

async function agreed(s: Situation, plan: Plan, yes: boolean): Promise<boolean> {
  out(describePlan(s, plan))
  out()
  if (yes) return true
  if (isInteractive()) {
    if (await confirm('Go ahead?', true)) {
      out()
      return true
    }
    out('Nothing was changed.')
    return false
  }
  out('Nothing was changed: this needs your OK, and there is no terminal to ask on. To do all of it:')
  out('  officemates up --yes')
  out('Or step by step:')
  out('  officemates hub                      start the office and leave it running')
  out('  officemates invite --auto-approve    print the command that connects a computer')
  out('  officemates setup claude             add Officemates to Claude Code')
  return false
}

async function joinLocalOffice(s: Situation, hub: LiveHub, plan: Plan): Promise<void> {
  const { createInviteInDataDir } = await import('../../hub/index')
  const invite = createInviteInDataDir(s.dataDir, { autoApprove: true, ttlMs: INVITE_TTL_MS })
  await joinAndStart({
    home: s.home,
    hubUrl: hub.state.url,
    code: invite.code,
    force: s.startsOver,
    policy: plan.localOnly ? ALLOW_POLICIES.work : ALLOW_POLICIES.read,
  })
}

/** Points this computer at its own office again after that moved to another port or address. */
async function followOffice(s: Situation, hub: LiveHub): Promise<boolean> {
  if (!s.machine || (await hubIdAt(s.machine.hubUrl)) === hub.hubId) return false
  saveMachineConfig(homePaths(s.home).config, { ...s.machine, hubUrl: hub.state.url })
  return true
}

/** Makes sure this version of the daemon runs, and says whether it reached the hub. */
async function bringUpDaemon(home: string, restart: boolean): Promise<LinkState> {
  clearStopMarker(home)
  const running = await probeDaemon(home)
  try {
    if (running && (restart || running.daemonVersion !== VERSION)) await restartDaemon(home)
    else await startDaemonDetached(home)
  } catch (e) {
    throw new CliError(
      `the daemon did not start: ${errorMessage(e)}`,
      1,
      'To find out why: officemates doctor',
    )
  }
  return linkRow('This computer', home)
}

/** After the first run: an update may have moved the programs that Claude Code starts. */
async function refreshClaude(home: string): Promise<void> {
  const bin = claudeBin()
  if (!bin) return
  const install = claudeInstall(home)
  if (!isConnected(install)) row('Claude Code', 'not connected. To connect it: officemates setup claude')
  else if (needsSetup(install)) await connectClaudeRow(home, bin)
}

/** Whether a browser started from here would show up in front of the person. */
function hasDesktop(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SSH_CONNECTION) return false
  return process.platform !== 'linux' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
}

async function openOffice(dataDir: string, state: HubRunState, open: boolean): Promise<void> {
  const { createLoginLinkInDataDir } = await import('../../hub/index')
  const { token } = createLoginLinkInDataDir(dataDir)
  const link = `${hubLoginBase(state)}/login#t=${encodeURIComponent(token)}`
  const opens = open && hasDesktop()
  out(
    opens
      ? 'Your office opens in the browser. If it does not, use this link:'
      : 'Open your office with this link:',
  )
  out(`  ${style.cyan(link)}`)
  out(style.dim('  It signs you in once, within 60 minutes. Keep it to yourself.'))
  if (opens) openBrowser(link, silentLogger)
  else if (process.env.SSH_CONNECTION && isLocalOnly(state)) {
    out('From another computer, first forward the port and leave that running:')
    out(`  ssh -L ${state.port}:localhost:${state.port} <this computer>`)
  }
}

interface UpOptions {
  port: number | undefined
  /** Whether Claude Code may be touched. */
  setup: boolean
  /** Whether to open a browser. */
  open: boolean
}

async function upHere(s: Situation, plan: Plan, opts: UpOptions): Promise<number> {
  const hub = await bringUpHub(s, opts.port)
  makePrivate(s.dataDir)
  if (plan.joins) await joinLocalOffice(s, hub, plan)
  const link = await bringUpDaemon(s.home, await followOffice(s, hub))
  if (link === 'refused') row('', 'To connect this computer again: officemates up --force')
  if (link === 'offline') row('', SEE_WHY)
  if (plan.joins && !plan.localOnly) row('Messages', `read. To change it: ${allowCommand('work')}`)
  let claudeConnected = isConnected(claudeInstall(s.home))
  if (plan.claude) claudeConnected = await connectClaudeRow(s.home, plan.claude)
  else if (!plan.joins && opts.setup) await refreshClaude(s.home)
  out()
  await openOffice(s.dataDir, hub.state, opts.open)
  out()
  if (plan.joins) nextSteps(claudeConnected)
  out(style.dim('After this computer restarts, run officemates again. To stop everything: officemates down'))
  return link === 'connected' ? 0 : 1
}

async function upElsewhere(s: Situation, machine: MachineConfig, setup: boolean): Promise<number> {
  row('Office', `'${machine.hubName ?? machine.hubId}' at ${machine.hubUrl}`)
  const link = await bringUpDaemon(s.home, false)
  if (setup) await refreshClaude(s.home)
  out()
  if (link === 'connected' || link === 'pending') {
    out(`Open it in a browser: ${style.cyan(machine.hubUrl)}`)
    return link === 'connected' ? 0 : 1
  }
  const answering = await hubIdAt(machine.hubUrl)
  if (answering && answering !== machine.hubId) {
    out(`A different office answers at this address (${answering}). This computer refuses it on purpose:`)
    out('it only connects to the one it joined.')
    out('If you expected that, join again:     officemates join <address> <code> --force')
  } else {
    out(
      answering
        ? 'That office answers, but it does not let this computer in.'
        : 'That office does not answer.',
    )
    out('To see what is wrong:                 officemates doctor')
  }
  out('To start an office on this computer:  officemates up --force')
  return 1
}

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'up',
    argv,
    {
      yes: { type: 'boolean', short: 'y' },
      'no-open': { type: 'boolean' },
      'no-setup': { type: 'boolean' },
      port: { type: 'string', short: 'p' },
      force: { type: 'boolean' },
    },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const port = intOption('up', 'port', values.port, 0, 65535)
  const noSetup = values['no-setup'] === true
  const home = officematesHome()
  await otherSetupDone(home)
  const before = await inspect(home, resolve(hubDataDir()), values.force === true)
  const asked = planFor(before, noSetup)
  if (asked.joins && !(await agreed(before, asked, values.yes === true))) return 1

  return withSetupLock(home, async () => {
    makePrivate(home)
    // Another `up` may have done all of it while this one asked or waited for its turn.
    const s = await inspectAgain(before)
    if (s.machine && s.machine.hubId !== s.officeId) return upElsewhere(s, s.machine, !noSetup)
    return upHere(s, stillToDo(planFor(s, noSetup), asked), {
      port,
      setup: !noSetup,
      open: values['no-open'] !== true,
    })
  })
}
