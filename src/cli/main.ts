import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { errorMessage, isOfficematesError } from '../shared/errors'
import { VERSION } from '../shared/version'
import { oldNode } from './node-version'
import { CliError, err, errStyle, ignoreClosedPipes, out, style } from './ui'

// Entry point of the `officemates` binary. Every command lives in its own module and is imported only
// when used, so `officemates hook` and `officemates mcp` start without loading the hub or the UI code.

export interface CommandModule {
  run(argv: string[]): Promise<number>
}

interface CommandEntry {
  summary: string
  load: () => Promise<CommandModule>
}

export const COMMANDS: Record<string, CommandEntry> = {
  up: {
    summary: 'Open your office. Sets everything up the first time (also: just `officemates`)',
    load: () => import('./commands/up'),
  },
  allow: {
    summary: 'Show or set what messages may do on this computer: read or work',
    load: () => import('./commands/allow'),
  },
  down: {
    summary: 'Stop the office and disconnect this computer',
    load: () => import('./commands/down'),
  },
  link: {
    summary: 'Connect any other app that speaks MCP, with an address and a token',
    load: () => import('./commands/link'),
  },
  hub: {
    summary: 'Run the office in this terminal, for example on a server',
    load: () => import('./commands/hub'),
  },
  invite: {
    summary: 'Create a one-time code that lets another computer join the office',
    load: () => import('./commands/invite'),
  },
  join: {
    summary: 'Join an office that runs elsewhere: officemates join <address> <code>',
    load: () => import('./commands/join'),
  },
  demo: {
    summary: 'Look at an office with made-up agents',
    load: () => import('./commands/demo'),
  },
  claude: {
    summary: 'Start one Claude Code session in the office, without changing any settings',
    load: () => import('./commands/claude'),
  },
  resident: {
    summary: 'Run an agent without a terminal, for example on a server',
    load: () => import('./commands/resident'),
  },
  setup: {
    summary: 'Install Officemates into Claude Code or Codex for every session',
    load: () => import('./commands/setup'),
  },
  uninstall: { summary: 'Undo `officemates setup` exactly', load: () => import('./commands/uninstall') },
  status: {
    summary: "Show this computer's connection to the office and its agents",
    load: () => import('./commands/status'),
  },
  doctor: {
    summary: 'Check the installation and explain what to fix',
    load: () => import('./commands/doctor'),
  },
  approvals: {
    summary: 'Allow or deny what resident agents on this computer ask for',
    load: () => import('./commands/approvals'),
  },
  daemon: {
    summary: 'Run or manage the background daemon (start, stop, status)',
    load: () => import('./commands/daemon'),
  },
  config: {
    summary: "Read or change this computer's settings (config get|set)",
    load: () => import('./commands/config'),
  },
  mcp: {
    summary: 'The MCP server agents start (stdio; used by integrations)',
    load: () => import('./commands/mcp'),
  },
  hook: {
    summary: 'The hook client agents run (used by integrations)',
    load: () => import('./commands/hook'),
  },
}

/** These still help with a Node.js that is too old for the rest, and a hook must never fail its session. */
const ANY_NODE = new Set(['doctor', 'uninstall', 'hook'])

const GROUPS: [string, string[]][] = [
  ['Start here', ['up', 'join', 'allow', 'status']],
  ['The office', ['down', 'invite', 'link', 'hub', 'demo']],
  ['Agents', ['setup', 'uninstall', 'claude', 'resident', 'approvals']],
  ['This computer', ['doctor', 'config', 'daemon']],
  ['Plumbing', ['mcp', 'hook']],
]

export function helpText(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((c) => c.length)) + 2
  const lines = [
    `${style.bold('officemates')} ${VERSION}: one chat with all your coding agents.`,
    '',
    'Usage: officemates                        open your office, set it up the first time',
    '       officemates <command> [options]',
  ]
  for (const [title, names] of GROUPS) {
    lines.push('', `${title}:`)
    for (const name of names) lines.push(`  ${name.padEnd(width)}${COMMANDS[name]?.summary ?? ''}`)
  }
  lines.push('', 'Run `officemates <command> --help` for details.')
  return lines.join('\n')
}

function closest(input: string): string | undefined {
  const names = Object.keys(COMMANDS)
  return names.find((n) => n.startsWith(input) || input.startsWith(n)) ?? names.find((n) => n.includes(input))
}

export async function main(argv: string[]): Promise<number> {
  const [cmd = 'up', ...rest] = argv
  if (cmd === '--help' || cmd === '-h') {
    out(helpText())
    return 0
  }
  if (cmd === 'help') {
    if (rest[0] && COMMANDS[rest[0]]) return dispatch(rest[0], ['--help'])
    out(helpText())
    return 0
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    out(VERSION)
    return 0
  }
  return dispatch(cmd, rest)
}

async function dispatch(cmd: string, rest: string[]): Promise<number> {
  const entry = COMMANDS[cmd]
  if (!entry) {
    const guess = closest(cmd)
    err(`Unknown command '${cmd}'.${guess ? ` Did you mean '${guess}'?` : ''}`)
    err('Run `officemates --help` to see all commands.')
    return 2
  }
  try {
    const trouble = ANY_NODE.has(cmd) || rest.includes('--help') ? undefined : oldNode()
    if (trouble) throw new CliError(trouble.message, 1, trouble.hint)
    const mod = await entry.load()
    return await mod.run(rest)
  } catch (e) {
    return reportError(e)
  }
}

export function reportError(e: unknown): number {
  if (e instanceof CliError) {
    err(`${errStyle.red('error:')} ${e.message}`)
    if (e.hint) err(e.hint)
    return e.exitCode
  }
  if (isOfficematesError(e)) {
    err(`${errStyle.red('error:')} ${e.message}`)
    return 1
  }
  err(`${errStyle.red('error:')} ${errorMessage(e)}`)
  if (process.env.OFFICEMATES_DEBUG && e instanceof Error && e.stack) err(e.stack)
  return 1
}

function isEntry(): boolean {
  const script = process.argv[1]
  if (!script) return false
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntry()) {
  ignoreClosedPipes()
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.exitCode = reportError(e)
    },
  )
}
