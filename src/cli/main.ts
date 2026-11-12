import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { errorMessage, isOfficematesError } from '../shared/errors'
import { VERSION } from '../shared/version'
import { CliError, err, out, style } from './ui'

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
  hub: {
    summary: 'Run the hub: the shared office server and its web UI',
    load: () => import('./commands/hub'),
  },
  invite: {
    summary: 'Create a one-time code that lets a machine join the hub',
    load: () => import('./commands/invite'),
  },
  join: {
    summary: 'Join this machine to a hub: officemates join <hub-url> <code>',
    load: () => import('./commands/join'),
  },
  demo: {
    summary: 'Watch a simulated office (no agents or accounts needed)',
    load: () => import('./commands/demo'),
  },
  claude: {
    summary: 'Start Claude Code connected to Officemates (no global config changes)',
    load: () => import('./commands/claude'),
  },
  resident: {
    summary: 'Run an always-on agent that wakes up when colleagues message it',
    load: () => import('./commands/resident'),
  },
  setup: {
    summary: 'Install Officemates into Claude Code or Codex for every session',
    load: () => import('./commands/setup'),
  },
  uninstall: { summary: 'Undo `officemates setup` exactly', load: () => import('./commands/uninstall') },
  status: {
    summary: "Show this machine's hub connection and agents",
    load: () => import('./commands/status'),
  },
  doctor: {
    summary: 'Check the installation and explain what to fix',
    load: () => import('./commands/doctor'),
  },
  daemon: {
    summary: 'Run or manage the background daemon (start, stop, status)',
    load: () => import('./commands/daemon'),
  },
  config: {
    summary: 'Read or change machine settings (config get|set)',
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

const GROUPS: [string, string[]][] = [
  ['Get started', ['hub', 'invite', 'join', 'demo']],
  ['Agents', ['claude', 'resident', 'setup', 'uninstall']],
  ['This machine', ['status', 'doctor', 'daemon', 'config']],
  ['Plumbing', ['mcp', 'hook']],
]

export function helpText(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((c) => c.length)) + 2
  const lines = [
    `${style.bold('officemates')} ${VERSION}: put your coding agents in one office.`,
    '',
    `Usage: officemates <command> [options]`,
  ]
  for (const [title, names] of GROUPS) {
    lines.push('', `${title}:`)
    for (const name of names) lines.push(`  ${name.padEnd(width)}${COMMANDS[name]?.summary ?? ''}`)
  }
  lines.push(
    '',
    'Typical setup:',
    '  1. On the hub machine:      officemates hub',
    '  2. Still there:             officemates invite',
    '  3. On each agent machine:   officemates join <hub-url> <code>',
    '  4. Start an agent:          officemates claude',
    '',
    'Run `officemates <command> --help` for details.',
  )
  return lines.join('\n')
}

function closest(input: string): string | undefined {
  const names = Object.keys(COMMANDS)
  return names.find((n) => n.startsWith(input) || input.startsWith(n)) ?? names.find((n) => n.includes(input))
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === '--help' || cmd === '-h') {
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
    const mod = await entry.load()
    return await mod.run(rest)
  } catch (e) {
    return reportError(e)
  }
}

export function reportError(e: unknown): number {
  if (e instanceof CliError) {
    err(`${style.red('error:')} ${e.message}`)
    if (e.hint) err(e.hint)
    return e.exitCode
  }
  if (isOfficematesError(e)) {
    err(`${style.red('error:')} ${e.message}`)
    return 1
  }
  err(`${style.red('error:')} ${errorMessage(e)}`)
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
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.exitCode = reportError(e)
    },
  )
}
