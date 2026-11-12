import { err } from '../ui'

const HELP = `Usage: officemates mcp

Runs the Officemates MCP server on stdin/stdout. Agents start it themselves (Claude Code through the
plugin, \`officemates claude\` or \`officemates setup claude\`; Codex through \`officemates setup codex\`).
It registers the session with the local daemon (starting the daemon when needed) and forwards the
officemates tools to it.`

export async function run(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    // stdout belongs to the protocol even for help: a misconfigured host might read it.
    err(HELP)
    return 0
  }
  const { runMcpServer } = await import('../../mcp/server')
  await runMcpServer()
  return 0
}
