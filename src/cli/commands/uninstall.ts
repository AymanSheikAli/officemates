import { officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { claudeBin } from '../detect'
import { runClaudeWith, uninstallClaude } from '../setup-claude'
import { uninstallCodex } from '../setup-codex'
import { out, style, UsageError } from '../ui'

const HELP = `Usage: officemates uninstall claude [--force]
       officemates uninstall codex

Removes exactly what \`officemates setup claude|codex\` added (hooks, permission rules, the MCP server
registration). When the settings file is otherwise unchanged, it is restored byte for byte. Backups
made by setup are kept.

Without setup's record (~/.officemates/setup/claude.json), uninstall only lists what it would remove;
--force removes it (Officemates hooks by marker, the officemates permission rules, the officemates
user-scope MCP server), even if you added them yourself.`

export async function run(argv: string[]): Promise<number> {
  const { values, positionals, help } = parseCommandArgs(
    'uninstall',
    argv,
    { force: { type: 'boolean' } },
    { maxPositionals: 1 },
  )
  if (help || positionals.length === 0) {
    out(HELP)
    return help ? 0 : 2
  }
  const home = officematesHome()
  const target = positionals[0]
  if (target === 'claude') {
    const bin = claudeBin()
    const r = await uninstallClaude(home, bin ? runClaudeWith(bin) : undefined, process.env, {
      force: values.force === true,
    })
    if (r.needsForce) {
      out('There is no record of an `officemates setup claude` here, so nothing was changed.')
      out('A forced uninstall would remove:')
      for (const line of r.wouldRemove ?? []) out(`  - ${line}`)
      out(style.yellow('Run `officemates uninstall claude --force` to remove them anyway.'))
      return 1
    }
    if (!r.hadManifest && !r.settingsChanged && !r.mcpRemoved) {
      out('Officemates was not set up for Claude Code here; nothing to remove.')
      return 0
    }
    if (r.restoredOriginal) out('Claude Code settings restored to exactly what they were before setup.')
    else if (r.removedFile) out('Removed the settings file that setup had created.')
    else if (r.settingsChanged)
      out('Removed the Officemates hooks and permission rules from your Claude Code settings.')
    if (r.mcpRemoved) out('Removed the officemates MCP server registration.')
    if (r.mcpNote) out(style.yellow(r.mcpNote))
    out(style.green('Done.'))
    return 0
  }
  if (target === 'codex') {
    const r = uninstallCodex(home)
    if (!r.hadManifest && !r.configChanged) {
      out('Officemates was not set up for Codex here; nothing to remove.')
      return 0
    }
    out(`${style.green('Done.')} Removed the Officemates block and hooks from your Codex configuration.`)
    return 0
  }
  throw new UsageError(`unknown target '${target}' (use claude or codex)`, 'uninstall')
}
