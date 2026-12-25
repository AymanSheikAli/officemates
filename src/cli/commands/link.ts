import { resolve } from 'node:path'
import type { IssuedLink } from '../../hub/index'
import { isOfficematesError } from '../../shared/errors'
import { needsInsecureJoin } from '../../shared/hosts'
import { type AppSetup, appSetups } from '../../shared/mcp-setup'
import { hubDataDir } from '../../shared/paths'
import { MCP_PATH } from '../../shared/protocol'
import { parseCommandArgs } from '../args'
import { requireOffice, sayIfStopped } from '../hub-control'
import { hubAddressForInvites, readHubState } from '../hub-state'
import { ago, CliError, out, style, table, UsageError } from '../ui'

const HELP = `Usage: officemates link <name> [options]
       officemates link --list
       officemates link --revoke <name>

Connects an app that speaks MCP over HTTP (Codex, Gemini CLI, GitHub Copilot and others) to the office. Run
it on the computer the office runs on. It prints the address, a token and the setup for common apps. The app
shows up in the office as <name>, and you write to it in the chat like to any other agent.

Claude Code does not need this: use officemates join on the computer it runs on.

Options:
  --allow-agents      let the app also talk with the other agents. Off by default: nothing checks what the
                      app does with what they write
  --list              show the connections
  --revoke <name>     remove a connection; its token stops working at once
  --url <address>     the address to print
  --data-dir <dir>    where the office keeps its data (default ~/.officemates-hub)`

export async function run(argv: string[]): Promise<number> {
  const { values, positionals, help } = parseCommandArgs(
    'link',
    argv,
    {
      'allow-agents': { type: 'boolean' },
      list: { type: 'boolean' },
      revoke: { type: 'string' },
      url: { type: 'string' },
      'data-dir': { type: 'string' },
    },
    { maxPositionals: 1 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const [name] = positionals
  const wanted = [name !== undefined, values.list === true, values.revoke !== undefined].filter(Boolean)
  if (wanted.length !== 1) throw new UsageError('give one of: a name, --list or --revoke <name>', 'link')
  const dataDir = resolve(values['data-dir'] ?? hubDataDir())
  requireOffice(dataDir)
  if (values.list) return list(dataDir)
  if (values.revoke !== undefined) return revoke(dataDir, values.revoke)
  return create(dataDir, name ?? '', values['allow-agents'] === true, values.url)
}

async function create(dataDir: string, name: string, peerTalk: boolean, url?: string): Promise<number> {
  await sayIfStopped(dataDir)
  const { link, token } = await issue(dataDir, name, peerTalk)
  const address = hubAddressForInvites(readHubState(dataDir), url)
  const endpoint = `${address.url}${MCP_PATH}`
  out(`Connection ${style.bold(link.name)} created.`)
  out(`  Address  ${style.cyan(endpoint)}`)
  out(`  Token    ${style.cyan(token)}  ${style.dim('(shown only once)')}`)
  out('')
  out(setupText(endpoint, token))
  out('')
  out('Then tell the app: "Join the office." It reads your messages for as long as it keeps listening.')
  out(
    peerTalk
      ? 'It also talks with the other agents (--allow-agents). Nothing checks what it does with their messages.'
      : 'It only talks with you. To let the other agents write to it: open its chat in the office, then Details.',
  )
  if (address.localOnly) {
    out('')
    out(style.yellow('This office only listens on this computer, so the app has to run here too.'))
  } else if (needsInsecureJoin(endpoint)) {
    out('')
    out(
      style.yellow(
        'This address is plain http, where others on the network could read the token. The office refuses it\n' +
          'unless it was started with --insecure. Use an https or Tailscale address (--url).',
      ),
    )
  }
  return 0
}

async function issue(dataDir: string, name: string, peerTalk: boolean): Promise<IssuedLink> {
  const { createLinkInDataDir } = await import('../../hub/index')
  try {
    return createLinkInDataDir(dataDir, { name, peerTalk })
  } catch (e) {
    // The name is taken, or there are too many of them.
    if (!isOfficematesError(e) || e.code !== 'conflict') throw e
    throw new CliError(
      e.message,
      1,
      'To see them: officemates link --list. To remove one: officemates link --revoke <name>',
    )
  }
}

/** Ready to paste. The token goes into the app's own settings, never into a project that others can read. */
function setupText(url: string, token: string): string {
  const where = (app: AppSetup) =>
    app.kind === 'run'
      ? 'run in a terminal'
      : app.kind === 'file'
        ? `in ${app.where}`
        : 'an MCP server over HTTP'
  return appSetups(url, token)
    .map((app) => `${style.bold(`${app.name}, ${where(app)}:`)}\n${app.text}`)
    .join('\n\n')
}

async function list(dataDir: string): Promise<number> {
  const { listLinksInDataDir } = await import('../../hub/index')
  const links = listLinksInDataDir(dataDir)
  if (links.length === 0) {
    out('No connections. Create one with: officemates link <name>')
    return 0
  }
  out(
    table([
      ['NAME', 'APP', 'TALKS WITH', 'LAST USED'],
      ...links.map((l) => [
        l.name,
        l.client ?? '-',
        l.peerTalk ? 'you and agents' : 'you',
        l.lastUsedAt === undefined ? 'never' : ago(l.lastUsedAt),
      ]),
    ]),
  )
  return 0
}

async function revoke(dataDir: string, name: string): Promise<number> {
  const { revokeLinkInDataDir } = await import('../../hub/index')
  if (!revokeLinkInDataDir(dataDir, name)) {
    throw new CliError(`there is no connection called '${name}'`, 1, 'Run: officemates link --list')
  }
  out(`Removed ${name}. Its token no longer works.`)
  return 0
}
