import { errorMessage } from '../shared/errors'
import { connectClaude } from './claude-install'
import { startDaemonDetached, stopDaemon } from './daemon-control'
import { type DaemonView, type LinkState, linkState, waitForLink } from './daemon-status'
import { claudeBin, codexBin } from './detect'
import { forgetHubState, type JoinRequest, type JoinResult, joinHub } from './join'
import { clearStopMarker } from './stop-marker'
import { err, errStyle, out, style, tildify } from './ui'

// The steps `officemates up` and `officemates join` share, and how they report them: one aligned line each.

const LABEL_WIDTH = 15
/** How long the daemon gets to connect before the output says that it is not connected. */
const LINK_WAIT_MS = 10_000

export function row(label: string, text: string): void {
  out(`  ${label.padEnd(LABEL_WIDTH)}${text}`)
}

/** A step that did not work, with the command that tries it again. */
export function failedRow(label: string, reason: string, retry: string): void {
  row(label, style.red(reason))
  row('', `Try again with: ${retry}`)
}

/**
 * Joins the hub and starts the daemon with the new identity. A daemon that still runs for the office this
 * computer was in before holds the old key in memory, so it stops first.
 */
export async function joinAndStart(
  req: JoinRequest,
  opts: { startDaemon: boolean } = { startDaemon: true },
): Promise<JoinResult> {
  const result = await joinHub(req)
  if (req.force) {
    const stopped = await stopDaemon(req.home).catch(() => 'still-running' as const)
    if (stopped === 'still-running') {
      failedRow(
        'Daemon',
        'still runs with the old identity',
        'officemates daemon stop && officemates daemon start',
      )
      return result
    }
    if (result.replaced?.hubId !== result.config.hubId) forgetHubState(req.home)
  }
  if (opts.startDaemon) await startDaemonRow(req.home)
  return result
}

/** Starts the daemon; joining is an explicit wish to be connected, so it ends an earlier `daemon stop`. */
async function startDaemonRow(home: string): Promise<void> {
  clearStopMarker(home)
  try {
    await startDaemonDetached(home)
  } catch (e) {
    err(errStyle.dim(errorMessage(e)))
    failedRow('Daemon', 'did not start', 'officemates daemon start')
  }
}

const LINK_TEXT: Record<LinkState, (daemon: DaemonView | undefined) => string> = {
  connected: (daemon) => `connected as ${style.bold(daemon?.hello.machine ?? '')}`,
  pending: () =>
    style.yellow('waiting for approval: in the office, open Settings, then Computers, and let it in'),
  // Either side can refuse: the office a revoked computer, this computer an office with another key.
  refused: (daemon) => style.red(`cannot connect: ${daemon?.report?.fatal}`),
  offline: (daemon) =>
    style.yellow(daemon ? 'not connected yet, it keeps trying' : 'not connected, the daemon is not running'),
}

/** The row below one that says 'offline'. */
export const SEE_WHY = 'To see why: officemates doctor'

/** Says whether the daemon that was just started reached the office. */
export async function linkRow(label: string, home: string): Promise<LinkState> {
  const daemon = await waitForLink(home, LINK_WAIT_MS)
  const link = linkState(daemon)
  row(label, LINK_TEXT[link](daemon))
  return link
}

/** Adds Officemates to Claude Code. The caller has asked. Returns whether sessions will join. */
export async function connectClaudeRow(home: string, bin: string): Promise<boolean> {
  const label = 'Claude Code'
  try {
    const result = await connectClaude(home, bin)
    if (result.mcpRegistered) {
      const backup = result.backupPath ? `, settings backed up as ${tildify(result.backupPath)}` : ''
      row(label, `connected${backup}`)
      return true
    }
    failedRow(label, result.mcpNote ?? 'the MCP server could not be registered', 'officemates setup claude')
  } catch (e) {
    failedRow(label, errorMessage(e), 'officemates setup claude')
  }
  return false
}

/** The last lines of a first run: how to get an agent into the chat. */
export function nextSteps(claudeConnected: boolean): void {
  if (claudeConnected) {
    out('Next: start Claude Code in a project. It shows up in the office, and you write to it there.')
    out('      Sessions that are already open join after a restart.')
  } else if (claudeBin()) {
    out('Next: connect Claude Code to the office.')
    out('        officemates setup claude    every session, through your user settings')
    out('        officemates claude          only the session it starts')
  } else {
    out('Next: Claude Code was not found on this computer. Install it, then run: officemates setup claude')
  }
  if (codexBin()) out(style.dim('Codex is here too. To connect it (experimental): officemates setup codex'))
}
