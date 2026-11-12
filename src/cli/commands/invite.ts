import { resolve } from 'node:path'
import { joinCommandFor } from '../../shared/hosts'
import { hubDataDir } from '../../shared/paths'
import { intOption, parseCommandArgs } from '../args'
import { hubAddressForInvites, hubDataExists, readHubState } from '../hub-state'
import { CliError, out, style, tildify } from '../ui'

const HELP = `Usage: officemates invite [options]

Creates a one-time invite code on the hub machine. Run the printed join command on the machine that
should join. Codes are single use and expire (15 minutes by default).

Options:
  --manual            the machine waits for your approval in the office (default: approved on join)
  --ttl <minutes>     how long the code stays valid (1-10080, default 15)
  --url <hub-url>     the hub address to print in the join command
  --data-dir <dir>    the hub's data directory (default ~/.officemates-hub)`

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'invite',
    argv,
    {
      manual: { type: 'boolean' },
      ttl: { type: 'string' },
      url: { type: 'string' },
      'data-dir': { type: 'string' },
    },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const ttlMinutes = intOption('invite', 'ttl', values.ttl, 1, 7 * 24 * 60) ?? 15
  const dataDir = resolve(values['data-dir'] ?? hubDataDir())
  if (!hubDataExists(dataDir)) {
    throw new CliError(
      `no hub data in ${tildify(dataDir)}`,
      1,
      'Run this on the hub machine after starting the hub (officemates hub), or pass --data-dir.',
    )
  }
  const { createInviteInDataDir } = await import('../../hub/index')
  const invite = createInviteInDataDir(dataDir, {
    autoApprove: values.manual !== true,
    ttlMs: ttlMinutes * 60_000,
  })
  const address = hubAddressForInvites(readHubState(dataDir), values.url)
  const minutes = Math.round((invite.expiresAt - Date.now()) / 60_000)
  out(`Invite code: ${style.bold(invite.display)}  ${style.dim(`(single use, expires in ${minutes} min)`)}`)
  out('')
  out('On the machine that should join, run:')
  out(`  ${style.cyan(joinCommandFor(address.url, invite.display))}`)
  if (values.manual === true) out(style.dim('You will approve the machine in the office before it can talk.'))
  if (address.localOnly && !values.url) {
    out('')
    out(
      style.yellow(
        'This hub only listens on this computer, so other machines cannot reach it yet. Restart it with\n' +
          '--host 0.0.0.0 (ideally behind TLS or on a private network), or pass --url with the address\n' +
          'other machines should use.',
      ),
    )
  }
  return 0
}
