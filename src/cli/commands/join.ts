import { ALLOW_POLICIES, type AllowMode } from '../../shared/config'
import { homePaths, officematesHome } from '../../shared/paths'
import { CHAT_VERSION, isAtLeast } from '../../shared/version'
import { parseCommandArgs } from '../args'
import { claudeInstall, isConnected, needsSetup } from '../claude-install'
import { claudeBin } from '../detect'
import {
  checkHubUrl,
  checkJoin,
  type JoinRequest,
  type JoinResult,
  type Membership,
  membershipAt,
  waitForApproval,
} from '../join'
import { ALLOW_MEANING, allowCommand } from '../local-policy'
import { connectClaudeRow, joinAndStart, linkRow, nextSteps, row, SEE_WHY } from '../onboarding'
import { withSetupLock } from '../setup-lock'
import { readStopMarker } from '../stop-marker'
import { ask, CliError, confirm, isInteractive, out, style, tildify, UsageError } from '../ui'
import { parseAllowMode } from './allow'

const HELP = `Usage: officemates join <address> <code> [options]

Joins this computer to an office that runs elsewhere. Get the code in the office (Connect an AI) or with
\`officemates invite\` on the computer the office runs on.

Options:
  --allow <mode>   what messages from the office may do here (default read, change it any time with
                   \`officemates allow\`)
                     read  ${ALLOW_MEANING.read}
                     work  ${ALLOW_MEANING.work}
  --name <name>    how this computer appears in the office (default: its hostname)
  --yes            do not ask; also adds Officemates to Claude Code for every session
  --no-setup       leave Claude Code alone
  --no-wait        do not wait until somebody lets this computer in
  --insecure       allow plain http:// where others can read it (not recommended)
  --force          join again with a new key (this computer already joined an office)`

const APPROVAL_WAIT_MS = 15 * 60 * 1000

async function askAllow(): Promise<AllowMode> {
  out('What may messages from this office do on this computer?')
  out(`  read   ${ALLOW_MEANING.read}`)
  out(`  work   ${ALLOW_MEANING.work}`)
  for (;;) {
    const answer = await ask('read or work? [read] ')
    if (answer === undefined) throw new CliError('stopped; nothing was changed')
    if (answer === '') return 'read'
    try {
      return parseAllowMode(answer, 'join')
    } catch {
      out('Please type read or work.')
    }
  }
}

/** The claude executable to connect, once the person agreed (or passed --yes). */
async function claudeToConnect(home: string, yes: boolean): Promise<string | undefined> {
  const bin = claudeBin()
  if (!bin || !needsSetup(claudeInstall(home))) return undefined
  if (yes) return bin
  const question =
    'Add Officemates to Claude Code for every session (hooks, permission rules, an MCP server)?'
  return (await confirm(question, true)) ? bin : undefined
}

function report(result: JoinResult, mode: AllowMode, home: string): void {
  const { config, hub } = result
  row('Office', `'${config.hubName ?? config.hubId}' at ${config.hubUrl}`)
  row('', style.dim('this computer remembers its key and refuses any other office at this address'))
  row('This computer', `joined as ${style.bold(config.name)}`)
  row(
    '',
    style.dim(`fingerprint ${result.deviceFingerprint}, settings in ${tildify(homePaths(home).config)}`),
  )
  const other = mode === 'read' ? 'work' : 'read'
  row('Messages', `${mode}. To change it: ${allowCommand(other)}`)
  if (config.insecure)
    row('', style.yellow('Plain http: others on the network can read and change the traffic.'))
  if (!isAtLeast(hub.version, CHAT_VERSION)) {
    row(
      '',
      style.yellow(`The office runs ${hub.version}, which cannot show you what agents answer. Update it.`),
    )
  }
}

/** Waits for the person in the office, who compares the fingerprint before letting the computer in. */
async function awaitApproval(result: JoinResult, wait: boolean): Promise<void> {
  const { config } = result
  out()
  out(
    `${style.yellow('Waiting for approval.')} In the office, let '${config.name}' in: Settings, then Computers.`,
  )
  out(`First check that it shows the fingerprint ${style.bold(result.deviceFingerprint)}.`)
  if (!wait) {
    out(style.dim('Not waiting for it (--no-wait). This computer connects once it is approved.'))
    return
  }
  out(style.dim('You can stop waiting with Ctrl-C. This computer connects once it is approved.'))
  const abort = new AbortController()
  const onInt = () => abort.abort()
  process.once('SIGINT', onInt)
  const outcome = await waitForApproval(config.hubUrl, config.deviceId, result.key, {
    timeoutMs: APPROVAL_WAIT_MS,
    signal: abort.signal,
  })
  process.off('SIGINT', onInt)
  if (outcome === 'revoked') throw new CliError('the office turned this computer away')
  out(
    outcome === 'approved'
      ? `${style.green('Approved.')} This computer connects in a few seconds.`
      : style.dim('Not approved yet.'),
  )
}

/** For somebody who runs the command in the office this computer is in already. Changes nothing. */
function alreadyIn({ config, status }: Membership, home: string): number {
  if (status === 'revoked') {
    throw new CliError(
      'this office does not let this computer in any more',
      1,
      'To join it again, as a new computer, run the same command with --force.',
    )
  }
  if (status === 'pending') {
    out(`This computer has joined this office already, as '${config.name}', and waits to be let in.`)
    out('In the office, open Settings, then Computers.')
    return 0
  }
  const connected = isConnected(claudeInstall(home))
  const next = connected ? ' Start Claude Code in a project, and it shows up there.' : ''
  out(`This computer is already in this office.${next}`)
  if (status === 'unreachable') out('The office does not answer right now. If it runs here: officemates up')
  else if (readStopMarker(home)) out('It is disconnected right now. To connect it again: officemates up')
  if (!connected) nextSteps(false)
  return 0
}

export async function run(argv: string[]): Promise<number> {
  const { values, positionals, help } = parseCommandArgs(
    'join',
    argv,
    {
      allow: { type: 'string' },
      name: { type: 'string' },
      insecure: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      'no-setup': { type: 'boolean' },
      'no-wait': { type: 'boolean' },
      // For tests: pair only.
      'no-daemon': { type: 'boolean' },
      force: { type: 'boolean' },
    },
    { maxPositionals: 2 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  if (positionals.length < 2)
    throw new UsageError('join needs the address of the office and the code', 'join')
  const [hubUrl = '', code = ''] = positionals
  const home = officematesHome()
  const yes = values.yes === true
  const request: JoinRequest = {
    home,
    hubUrl,
    code,
    ...(values.name ? { name: values.name } : {}),
    insecure: values.insecure === true,
    force: values.force === true,
  }
  if (!request.force) {
    const membership = await membershipAt(home, checkHubUrl(hubUrl, request.insecure === true).url)
    if (membership) return alreadyIn(membership, home)
  }
  checkJoin(request)

  // All questions come first, so nobody has to sit through the rest.
  const asks = isInteractive() && !yes
  let mode: AllowMode = 'read'
  if (values.allow !== undefined) mode = parseAllowMode(values.allow, 'join')
  else if (asks) mode = await askAllow()
  const claude = values['no-setup'] === true ? undefined : await claudeToConnect(home, yes)
  let claudeConnected = false
  if (asks) out()

  const result = await withSetupLock(home, async () => {
    const joined = await joinAndStart(
      { ...request, policy: ALLOW_POLICIES[mode] },
      { startDaemon: values['no-daemon'] !== true },
    )
    report(joined, mode, home)
    claudeConnected = claude ? await connectClaudeRow(home, claude) : isConnected(claudeInstall(home))
    return joined
  })
  if (result.status === 'pending') await awaitApproval(result, values['no-wait'] !== true)
  else if (values['no-daemon'] !== true && (await linkRow('Connection', home)) !== 'connected')
    row('', SEE_WHY)
  out()
  nextSteps(claudeConnected)
  return 0
}
