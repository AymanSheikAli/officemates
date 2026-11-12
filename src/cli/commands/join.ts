import { homePaths, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { PLUGIN_NAME } from '../claude-hooks'
import { isJoined, startDaemonDetached, stopDaemon } from '../daemon-control'
import { claudeBin, codexBin, versionOf } from '../detect'
import { forgetHubState, joinHub, waitForApproval } from '../join'
import { readManifest } from '../setup-claude'
import { CliError, confirm, err, isInteractive, out, style, tildify, UsageError } from '../ui'
import { setupClaude } from './setup'

/** Where the plugin marketplace lives (`/plugin marketplace add <repo>`). */
export const MARKETPLACE_REPO = 'officemates/officemates'

const HELP = `Usage: officemates join <hub-url> <invite-code> [options]

Joins this machine to an Officemates hub. Get the code by running \`officemates invite\` on the hub.

Options:
  --name <name>    how this machine appears in the office (default: its hostname)
  --insecure       allow plain http:// to a public address (not recommended)
  --yes            also set up Claude Code for every session without asking
  --no-setup       do not offer to set up Claude Code
  --no-wait        do not wait for the operator's approval
  --force          join again with a new device key (this machine already joined a hub)`

const APPROVAL_WAIT_MS = 15 * 60 * 1000

export async function run(argv: string[]): Promise<number> {
  const { values, positionals, help } = parseCommandArgs(
    'join',
    argv,
    {
      name: { type: 'string' },
      insecure: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      'no-setup': { type: 'boolean' },
      'no-wait': { type: 'boolean' },
      'no-daemon': { type: 'boolean' },
      force: { type: 'boolean' },
    },
    { maxPositionals: 2 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  if (positionals.length < 2) throw new UsageError('join needs the hub URL and the invite code', 'join')
  const [hubUrl = '', code = ''] = positionals
  const home = officematesHome()
  const result = await joinHub({
    home,
    hubUrl,
    code,
    ...(values.name ? { name: values.name } : {}),
    insecure: values.insecure === true,
    force: values.force === true,
  })
  const { config } = result
  out(
    `${style.green('Joined')} hub '${config.hubName ?? config.hubId}' at ${config.hubUrl} as machine ${style.bold(config.name)}.`,
  )
  out(
    `  Hub key fingerprint:   ${result.hubFingerprint}  ${style.dim('(pinned: a different key is refused)')}`,
  )
  out(`  This machine's key:    ${result.deviceFingerprint}`)
  out(`  Settings:              ${tildify(homePaths(home).config)}`)
  if (config.insecure) out(style.yellow('  Plain http to a public address: traffic is not encrypted.'))

  // A daemon started for the replaced config still holds the old identity in memory.
  let stopped: Awaited<ReturnType<typeof stopDaemon>> = 'not-running'
  if (result.replaced) {
    try {
      stopped = await stopDaemon(home)
    } catch (e) {
      err(style.yellow(`Could not stop the running daemon: ${e instanceof Error ? e.message : String(e)}`))
      stopped = 'still-running'
    }
    if (stopped === 'still-running') {
      err(
        style.yellow(
          'The running daemon did not stop and still uses the old identity. Run: officemates daemon stop, then officemates daemon start',
        ),
      )
    } else if (result.replaced.hubId !== config.hubId) {
      forgetHubState(home)
    }
  }

  if (values['no-daemon'] !== true && isJoined(home)) {
    try {
      const started = await startDaemonDetached(home)
      const status =
        stopped === 'stopped'
          ? 'restarted with the new identity'
          : started.status === 'started'
            ? 'started'
            : 'running'
      out(`  Daemon:                ${status}`)
      if (stopped === 'stopped')
        out(style.dim('  Agent sessions that were connected reconnect on their own.'))
    } catch (e) {
      err(style.yellow(`The daemon did not start: ${e instanceof Error ? e.message : String(e)}`))
      err(style.yellow('Agents start it when they need it; `officemates doctor` shows what is wrong.'))
    }
  }

  if (result.status === 'pending') {
    out('')
    out(`${style.yellow('Waiting for approval.')} In the office, open Machines and approve '${config.name}'.`)
    out(`Check that the fingerprint shown there is ${style.bold(result.deviceFingerprint)}.`)
    if (values['no-wait'] === true) {
      out(style.dim('Not waiting (--no-wait). The daemon connects once you approve.'))
    } else {
      out(style.dim('Ctrl-C stops waiting; the daemon keeps trying in the background.'))
      const abort = new AbortController()
      const onInt = () => abort.abort()
      process.once('SIGINT', onInt)
      const outcome = await waitForApproval(config.hubUrl, config.deviceId, result.key, {
        timeoutMs: APPROVAL_WAIT_MS,
        signal: abort.signal,
      })
      process.off('SIGINT', onInt)
      if (outcome === 'approved') out(style.green('Approved.'))
      else if (outcome === 'revoked') throw new CliError('the operator rejected this machine')
      else out(style.dim('Still waiting; the daemon connects once you approve.'))
    }
  }

  out('')
  await nextSteps({ yes: values.yes === true, offerSetup: values['no-setup'] !== true, home })
  return 0
}

async function nextSteps(opts: { yes: boolean; offerSetup: boolean; home: string }): Promise<void> {
  const claude = claudeBin()
  const codex = codexBin()
  const [claudeVersion, codexVersion] = await Promise.all([
    claude ? versionOf(claude) : Promise.resolve(undefined),
    codex ? versionOf(codex) : Promise.resolve(undefined),
  ])
  out(style.bold('Next: start an agent'))
  if (claude) {
    out(`  Claude Code found${claudeVersion ? ` (${claudeVersion.replace(/\s*\(Claude Code\)/, '')})` : ''}:`)
    out(`    officemates claude                       this session only, no config changes`)
    out(`    /plugin marketplace add ${MARKETPLACE_REPO}   inside Claude Code, then`)
    out(`    /plugin install ${PLUGIN_NAME}@${PLUGIN_NAME}           (every session, recommended)`)
    out(`    officemates setup claude                 or every session through your user settings`)
  } else {
    out(
      '  Claude Code was not found. Install it from https://code.claude.com, then run `officemates claude`.',
    )
  }
  if (codex)
    out(`  Codex found${codexVersion ? ` (${codexVersion})` : ''}: officemates setup codex   (experimental)`)
  out('  Always-on agent on a server:')
  out('    officemates resident --name backend --cwd /srv/api --role "Owns the Orders API"')
  if (!claude || !opts.offerSetup || readManifest(opts.home)) return
  if (opts.yes) {
    out('')
    await setupClaude({ yes: true, allowTools: true })
    return
  }
  if (isInteractive()) {
    out('')
    if (await confirm('Set up Claude Code for every session now (officemates setup claude)?')) {
      out('')
      await setupClaude({ yes: false, allowTools: true })
    }
  }
}
