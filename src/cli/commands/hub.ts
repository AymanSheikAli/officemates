import { resolve } from 'node:path'
import { DEFAULTS } from '../../shared/limits'
import { hubDataDir } from '../../shared/paths'
import { intOption, parseCommandArgs } from '../args'
import { hubAddressForInvites, hubDataExists, hubLoginBase, readHubState, writeHubState } from '../hub-state'
import { CliError, err, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates hub [options]
       officemates hub token --rotate [--data-dir <dir>] [--url <hub-url>]
       officemates hub audit [--data-dir <dir>]

Runs the hub: the shared office server. Machines join it, agents talk through it and you watch
the office in your browser. The first run prints a private login link.

Options:
  --port <n>          port to listen on (default ${DEFAULTS.HUB_PORT})
  --host <addr>       address to bind (default ${DEFAULTS.HUB_HOST}: this computer only).
                      Use 0.0.0.0 to accept other machines, ideally behind TLS (see docs).
  --public-url <url>  the address people and machines use (behind a proxy or TLS terminator)
  --data-dir <dir>    where the hub keeps its data (default ~/.officemates-hub)
  --name <name>       a display name for this hub

  hub token --rotate  issue a new login link; the old one stops working and operators are signed out
  hub audit           verify the audit log and print its newest row (keep that line somewhere else:
                      a log whose newest rows were deleted no longer reaches it)`

function dataDirOf(raw: string | undefined): string {
  return resolve(raw ?? hubDataDir())
}

async function token(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'hub token',
    argv,
    { rotate: { type: 'boolean' }, 'data-dir': { type: 'string' }, url: { type: 'string' } },
    { maxPositionals: 0 },
  )
  if (help || values.rotate !== true) {
    out('Usage: officemates hub token --rotate [--data-dir <dir>] [--url <hub-url>]')
    out('Issues a new operator login link. The old link stops working and everyone is signed out.')
    return help ? 0 : 2
  }
  const dataDir = dataDirOf(values['data-dir'])
  if (!hubDataExists(dataDir)) {
    throw new CliError(`no hub data in ${tildify(dataDir)}`, 1, 'Start a hub first: officemates hub')
  }
  const { rotateAdminToken } = await import('../../hub/index')
  const newToken = rotateAdminToken(dataDir)
  const base = hubLoginBase(readHubState(dataDir), values.url)
  out('New login link (keep it private; the old one no longer works):')
  out(`  ${style.cyan(`${base}/login#t=${encodeURIComponent(newToken)}`)}`)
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
  if (!hubDataExists(dataDir)) {
    throw new CliError(`no hub data in ${tildify(dataDir)}`, 1, 'Start a hub first: officemates hub')
  }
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

export async function run(argv: string[]): Promise<number> {
  if (argv[0] === 'token') return token(argv.slice(1))
  if (argv[0] === 'audit') return audit(argv.slice(1))
  const { values, help } = parseCommandArgs(
    'hub',
    argv,
    {
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      'public-url': { type: 'string' },
      'data-dir': { type: 'string' },
      name: { type: 'string' },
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
  if (publicUrl !== undefined) {
    let u: URL
    try {
      u = new URL(publicUrl)
    } catch {
      throw new UsageError(`--public-url is not a URL: ${publicUrl}`, 'hub')
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:')
      throw new UsageError('--public-url must be http(s)', 'hub')
  }
  const dataDir = dataDirOf(values['data-dir'])
  const { startHub } = await import('../../hub/index')
  const handle = await startHub({
    port,
    host,
    dataDir,
    ...(publicUrl ? { publicUrl } : {}),
    ...(values.name ? { name: values.name } : {}),
  })
  writeHubState(dataDir, {
    url: handle.url,
    port: handle.port,
    host,
    ...(publicUrl ? { publicUrl } : {}),
    pid: process.pid,
    startedAt: Date.now(),
  })
  const state = readHubState(dataDir)
  const address = hubAddressForInvites(state)
  out(
    `${style.bold('Officemates hub')} is running at ${style.cyan(publicUrl ?? handle.url)}  ${style.dim(`(data: ${tildify(dataDir)})`)}`,
  )
  out('')
  if (handle.adminToken) {
    out('Open your office (first run; this link logs you in, keep it private):')
    out(`  ${style.cyan(handle.operatorLoginUrl())}`)
  } else {
    out(`Open your office: ${style.cyan(`${hubLoginBase(state)}/`)}`)
    out(style.dim('  Lost the login link? officemates hub token --rotate'))
  }
  out('')
  out(`Invite a machine:  ${style.bold('officemates invite')}`)
  if (address.localOnly) {
    out(
      style.yellow(
        'Note: the hub only listens on this computer. To let other machines join, restart it with\n' +
          '      --host 0.0.0.0 (ideally behind TLS or on a private network such as Tailscale).',
      ),
    )
  }
  out(style.dim('Stop with Ctrl-C.'))

  await new Promise<void>((done) => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => done())
  })
  err('Stopping the hub...')
  await handle.close()
  return 0
}
