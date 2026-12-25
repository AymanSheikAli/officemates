import { resolve } from 'node:path'
import type { HubHandle, StartHubOptions } from '../../hub/index'
import { isOfficematesError } from '../../shared/errors'
import { type HubExposure, hubExposure, insecureExposureMessage } from '../../shared/hosts'
import { REPO_URL } from '../../shared/install'
import { DEFAULTS } from '../../shared/limits'
import { hubDataDir, officematesHome } from '../../shared/paths'
import { VERSION } from '../../shared/version'
import { intOption, parseCommandArgs } from '../args'
import { probeHub, requireOffice, sayIfStopped } from '../hub-control'
import {
  type HubRunState,
  hubAddressForInvites,
  hubLoginBase,
  isLocalOnly,
  readHubState,
  writeHubState,
} from '../hub-state'
import { reachableOfficeNote } from '../local-policy'
import { ago, CliError, err, out, style, table, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates hub [options]
       officemates hub login-link [--data-dir <dir>] [--url <address>]
       officemates hub sign-out-all [--data-dir <dir>] [--url <address>]
       officemates hub audit [--data-dir <dir>]

Runs the office in this terminal. Computers join it, and you open it in your browser. When nobody can
sign in yet, it prints a sign-in link. To run it in the background instead, with this computer joined to
it: officemates up

Options:
  --port <n>          port to listen on (default ${DEFAULTS.HUB_PORT})
  --host <addr>       address to bind (default ${DEFAULTS.HUB_HOST}: this computer only). Any other
                      address needs an https --public-url or a Tailscale address (see docs).
  --public-url <url>  the address people and computers use (behind a proxy or TLS terminator)
  --data-dir <dir>    where the office keeps its data (default ~/.officemates-hub)
  --name <name>       the name of the office
  --insecure          allow plain http where other computers can read it (not recommended)

  hub login-link      print a new sign-in link: it works once and expires in 60 minutes
  hub sign-out-all    sign out every browser, cancel unused sign-in links and codes, list the
                      computers that joined since the last time, and print a new sign-in link
  hub audit           verify the audit log and print its newest row (keep that line somewhere else:
                      a log whose newest rows were deleted no longer reaches it)`

const LINK_NOTE = 'works once and expires in 60 minutes; keep it private'

function dataDirOf(raw: string | undefined): string {
  return resolve(raw ?? hubDataDir())
}

function plural(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`
}

async function loginLink(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'hub login-link',
    argv,
    { 'data-dir': { type: 'string' }, url: { type: 'string' } },
    { maxPositionals: 0 },
  )
  if (help) {
    out('Usage: officemates hub login-link [--data-dir <dir>] [--url <address>]')
    out('Prints a new sign-in link for the office. It works once and expires in 60 minutes.')
    return 0
  }
  const dataDir = dataDirOf(values['data-dir'])
  requireOffice(dataDir)
  await sayIfStopped(dataDir)
  const { createLoginLinkInDataDir } = await import('../../hub/index')
  const link = createLoginLinkInDataDir(dataDir)
  const base = hubLoginBase(readHubState(dataDir), values.url)
  out(`Sign-in link (${LINK_NOTE}):`)
  out(`  ${style.cyan(`${base}/login#t=${encodeURIComponent(link.token)}`)}`)
  return 0
}

async function signOutAll(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'hub sign-out-all',
    argv,
    { 'data-dir': { type: 'string' }, url: { type: 'string' } },
    { maxPositionals: 0 },
  )
  if (help) {
    out('Usage: officemates hub sign-out-all [--data-dir <dir>] [--url <address>]')
    out('Signs out every browser, cancels unused sign-in links and codes, lists the computers that')
    out('joined since the last sign-out-all, and prints a new sign-in link. Works while the office runs.')
    return 0
  }
  const dataDir = dataDirOf(values['data-dir'])
  requireOffice(dataDir)
  await sayIfStopped(dataDir)
  const { signOutAllInDataDir } = await import('../../hub/index')
  const r = signOutAllInDataDir(dataDir)
  out(
    `Signed out ${plural(r.sessions, 'browser')}. Cancelled ${plural(r.links, 'unused sign-in link')} ` +
      `and ${plural(r.invites, 'unused code')}.`,
  )
  out(style.dim('Office tabs that are open close within a few seconds.'))
  out('')
  const since = r.since === undefined ? 'the office was set up' : `the last sign-out-all (${ago(r.since)})`
  if (r.joined.length === 0) out(`No computer joined since ${since}.`)
  else {
    out(`Computers that joined since ${since}:`)
    out(
      table([
        ['  NAME', 'STATUS', 'FINGERPRINT', 'JOINED'],
        ...r.joined.map((d) => [`  ${d.name}`, d.status, d.fingerprint, ago(d.createdAt)]),
      ]),
    )
    out('Check that you know each one. Remove the others in the office: Settings, then Computers.')
  }
  if (r.apps.length > 0) {
    out('')
    out(`Connected apps: ${r.apps.join(', ')}`)
    out('Their tokens still work. Remove one with: officemates link --revoke <name>')
  }
  out('')
  const base = hubLoginBase(readHubState(dataDir), values.url)
  out(`New sign-in link (${LINK_NOTE}):`)
  out(`  ${style.cyan(`${base}/login#t=${encodeURIComponent(r.link.token)}`)}`)
  return 0
}

async function audit(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'hub audit',
    argv,
    { 'data-dir': { type: 'string' } },
    { maxPositionals: 0 },
  )
  if (help) {
    out('Usage: officemates hub audit [--data-dir <dir>]')
    out('Verifies the hash chain of the audit log and prints its newest row (seq and hash).')
    return 0
  }
  const dataDir = dataDirOf(values['data-dir'])
  requireOffice(dataDir)
  const { auditSummaryInDataDir } = await import('../../hub/index')
  const summary = auditSummaryInDataDir(dataDir)
  if (summary.ok) out(`${style.green('Audit log intact')}: ${summary.verified} rows verified.`)
  else out(style.red(`Audit log broken at row ${summary.brokenAt ?? '?'} (${summary.verified} rows verify).`))
  if (summary.head) out(`Newest row: seq ${summary.head.seq}  hash ${summary.head.hash}`)
  out(
    style.dim(
      'Compare with a line you kept earlier: a smaller seq, or another hash at that seq, means rows went.',
    ),
  )
  return summary.ok ? 0 : 1
}

function checkPublicUrl(publicUrl: string): void {
  let u: URL
  try {
    u = new URL(publicUrl)
  } catch {
    throw new UsageError(`--public-url is not a URL: ${publicUrl}`, 'hub')
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new UsageError('--public-url must be http(s)', 'hub')
}

async function start(opts: StartHubOptions): Promise<HubHandle> {
  // Two hubs on one database would each serve half of the office.
  const running = await probeHub(opts.dataDir)
  if (running) {
    throw new CliError(
      `this office already runs at ${hubLoginBase(running.state)}`,
      1,
      running.state.background
        ? 'Stop it with: officemates down'
        : `Stop it first (pid ${running.state.pid}).`,
    )
  }
  const { startHub } = await import('../../hub/index')
  try {
    return await startHub(opts)
  } catch (e) {
    if (isOfficematesError(e) && e.code === 'unavailable')
      throw new CliError(e.message, 1, 'Choose another one: officemates hub --port <n>')
    throw e
  }
}

/** What the person who started the hub in a terminal needs to know. */
function announce(handle: HubHandle, state: HubRunState, exposure: HubExposure, dataDir: string): void {
  out(
    `${style.bold('The office')} is running at ${style.cyan(state.publicUrl ?? handle.url)}  ${style.dim(`(data: ${tildify(dataDir)})`)}`,
  )
  if (!exposure.ok) {
    out(
      style.yellow(
        `Warning (--insecure): ${exposure.reason}. Sign-in links, session cookies and messages cross\n` +
          'the network unencrypted, and the office accepts sign-ins over plain http from any address.',
      ),
    )
  }
  out('')
  if (handle.loginLink) {
    out(`Open your office with this sign-in link (${LINK_NOTE}):`)
    out(`  ${style.cyan(handle.loginLink.url)}`)
  } else {
    out(`Open your office: ${style.cyan(`${hubLoginBase(state)}/`)}`)
    out(style.dim('  Need a sign-in link? officemates hub login-link'))
  }
  out('')
  out(`Let another computer join:  ${style.bold('officemates invite')}`)
  if (hubAddressForInvites(state).localOnly) {
    out(
      style.yellow(
        'Note: the office only listens on this computer. To let other computers join, give it an https\n' +
          '      --public-url behind a TLS proxy, or bind a Tailscale address with --host.',
      ),
    )
  }
  const note = isLocalOnly(state) ? undefined : reachableOfficeNote(officematesHome(), handle.hubId)
  if (note) out(style.yellow(note))
  out(style.dim('Stop with Ctrl-C.'))
}

export async function run(argv: string[]): Promise<number> {
  if (argv[0] === 'login-link') return loginLink(argv.slice(1))
  if (argv[0] === 'sign-out-all') return signOutAll(argv.slice(1))
  if (argv[0] === 'audit') return audit(argv.slice(1))
  if (argv[0] === 'token') {
    throw new UsageError(
      'the reusable login token is gone. Run `officemates hub login-link` for a one-time sign-in link, ' +
        'or `officemates hub sign-out-all` to sign everyone out.',
      'hub',
    )
  }
  const { values, help } = parseCommandArgs(
    'hub',
    argv,
    {
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      'public-url': { type: 'string' },
      'data-dir': { type: 'string' },
      name: { type: 'string' },
      insecure: { type: 'boolean' },
      // How `officemates up` runs it, with a name for this start (HubRunState.background): the output is a
      // log file, where a sign-in link has no place.
      background: { type: 'string' },
    },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const port = intOption('hub', 'port', values.port, 0, 65535) ?? DEFAULTS.HUB_PORT
  const host = values.host ?? DEFAULTS.HUB_HOST
  const publicUrl = values['public-url']
  if (publicUrl !== undefined) checkPublicUrl(publicUrl)
  const insecure = values.insecure === true
  const { background } = values
  const exposure = hubExposure(host, publicUrl)
  if (!exposure.ok && !insecure) {
    throw new CliError(
      insecureExposureMessage(exposure.reason),
      1,
      `How to set it up with Caddy, your own proxy or Tailscale: ${REPO_URL}/blob/main/docs/self-hosting.md`,
    )
  }
  const dataDir = dataDirOf(values['data-dir'])
  const handle = await start({
    port,
    host,
    dataDir,
    ...(publicUrl ? { publicUrl } : {}),
    ...(values.name ? { name: values.name } : {}),
    ...(insecure ? { insecure } : {}),
  })
  const state: HubRunState = {
    url: handle.url,
    port: handle.port,
    host,
    ...(publicUrl ? { publicUrl } : {}),
    ...(insecure ? { insecure } : {}),
    pid: process.pid,
    startedAt: Date.now(),
    hubId: handle.hubId,
    version: VERSION,
    ...(background ? { background } : {}),
  }
  writeHubState(dataDir, state)
  if (!background) announce(handle, state, exposure, dataDir)

  await new Promise<void>((done) => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => done())
  })
  if (!background) err('Stopping the office...')
  await handle.close()
  return 0
}
