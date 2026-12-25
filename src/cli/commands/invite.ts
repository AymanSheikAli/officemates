import { resolve } from 'node:path'
import { joinCommandFor, needsInsecureJoin } from '../../shared/hosts'
import { INSTALL_COMMAND } from '../../shared/install'
import { hubDataDir } from '../../shared/paths'
import { intOption, parseCommandArgs } from '../args'
import { requireOffice, sayIfStopped } from '../hub-control'
import { hubAddressForInvites, readHubState } from '../hub-state'
import { out, style } from '../ui'

const HELP = `Usage: officemates invite [options]

Creates a one-time code that lets another computer join. Run it on the computer the office runs on, and the
join command it prints on the other one. Then let that computer in, in the office, after you compared its
fingerprint. Codes are single use and expire (15 minutes by default).

Options:
  --auto-approve      let the computer in as soon as it joins, without approval in the office
  --ttl <minutes>     how long the code stays valid (1-10080, default 15)
  --url <address>     the address to print in the join command
  --data-dir <dir>    where the office keeps its data (default ~/.officemates-hub)`

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'invite',
    argv,
    {
      'auto-approve': { type: 'boolean' },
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
  requireOffice(dataDir)
  await sayIfStopped(dataDir)
  const autoApprove = values['auto-approve'] === true
  const { createInviteInDataDir } = await import('../../hub/index')
  const invite = createInviteInDataDir(dataDir, { autoApprove, ttlMs: ttlMinutes * 60_000 })
  const address = hubAddressForInvites(readHubState(dataDir), values.url)
  const minutes = Math.round((invite.expiresAt - Date.now()) / 60_000)
  out(`Invite code: ${style.bold(invite.display)}  ${style.dim(`(single use, expires in ${minutes} min)`)}`)
  out('')
  out('On the computer that should join, run:')
  out(`  ${style.cyan(joinCommandFor(address.url, invite.display))}`)
  out(style.dim('If Officemates is not installed there yet, run this first:'))
  out(style.dim(`  ${INSTALL_COMMAND}`))
  if (autoApprove) out(style.dim('The computer is let in as soon as it joins (--auto-approve).'))
  else {
    out(
      'Then let it in: in the office, open Settings, then Computers. First check that the fingerprint shown\n' +
        'there is the one `officemates join` printed on that computer.',
    )
  }
  if (needsInsecureJoin(address.url)) {
    out('')
    out(
      style.yellow(
        'This address is plain http, so `officemates join` refuses it unless that computer adds --insecure.\n' +
          'Anyone on the network between them could read or change the traffic.',
      ),
    )
  }
  if (address.localOnly && !values.url) {
    out('')
    out(
      style.yellow(
        'This office only listens on this computer, so other computers cannot reach it yet. To open it up, stop\n' +
          'it (officemates down) and start it once in one of these ways. After that, officemates up keeps it.\n' +
          '  over Tailscale:      officemates hub --host <the Tailscale address of this computer>\n' +
          '  behind a TLS proxy:  officemates hub --public-url https://<your-domain>\n' +
          'If others can reach it already, print the command with that address: officemates invite --url <url>',
      ),
    )
  }
  return 0
}
