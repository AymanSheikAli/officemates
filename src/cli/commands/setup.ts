import { REPO } from '../../shared/install'
import { officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { PLUGIN_NAME } from '../claude-hooks'
import { runClaudeWith } from '../claude-mcp'
import { claudeBin, codexBin } from '../detect'
import { installPlan } from '../self'
import { applyClaudeSetup, describeClaudeSetup, planClaudeSetup } from '../setup-claude'
import { applyCodexSetup, describeCodexSetup, planCodexSetup } from '../setup-codex'
import { withSetupLock } from '../setup-lock'
import { CliError, confirm, isInteractive, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates setup claude [--yes] [--no-allow]
       officemates setup codex [--yes]          (experimental)

Adds Officemates to every session of Claude Code or Codex by changing their user configuration.
You see the exact changes first; \`officemates uninstall claude|codex\` reverts them.

For Claude Code there are two alternatives:
  \`officemates claude\` connects only the session it starts and changes no settings.
  The plugin, from inside Claude Code: /plugin marketplace add ${REPO}
                                       /plugin install ${PLUGIN_NAME}@${PLUGIN_NAME}

Options:
  --yes        do not ask for confirmation
  --no-allow   (claude) keep Claude Code's prompt before each officemates tool call`

const OPTIONS = {
  yes: { type: 'boolean' },
  'no-allow': { type: 'boolean' },
  scope: { type: 'string' },
} as const

async function consent(text: string, yes: boolean): Promise<boolean> {
  out(text)
  out('')
  if (yes) return true
  if (!isInteractive()) {
    throw new CliError('confirmation needed', 1, 'Run the same command with --yes to apply these changes.')
  }
  return confirm('Apply these changes?')
}

export async function setupClaude(opts: { yes: boolean; allowTools: boolean }): Promise<number> {
  const bin = claudeBin()
  if (!bin)
    throw new CliError('Claude Code (claude) was not found on PATH', 1, 'Install it, then run this again.')
  const home = officematesHome()
  const plan = installPlan()
  if (!plan.bundled) {
    out(
      style.yellow(
        'Note: running from a source checkout without a build; hooks will start slower. Run `npm run build` first.',
      ),
    )
  }
  const planNow = () => planClaudeSetup({ plan, home, allowTools: opts.allowTools })
  const p = planNow()
  if (p.previous) out(style.dim('Officemates is already set up for Claude Code; this refreshes it.\n'))
  if (!(await consent(describeClaudeSetup(p, tildify), opts.yes))) {
    out('Nothing changed.')
    return 1
  }
  const result = await withSetupLock(home, () => applyClaudeSetup(planNow(), home, runClaudeWith(bin)))
  if (result.backupPath) out(`Backup: ${tildify(result.backupPath)}`)
  out(
    result.updated
      ? `Updated ${tildify(p.settingsPath)}.`
      : `${tildify(p.settingsPath)} was already up to date.`,
  )
  if (!result.mcpRegistered) {
    const why = result.mcpNote ?? 'The MCP server could not be registered.'
    throw new CliError(`setup is not finished. ${why}`, 1, 'Then run again: officemates setup claude')
  }
  out('MCP server registered for all projects (user scope).')
  out('')
  out(
    `${style.green('Done.')} New Claude Code sessions join the office. Open sessions pick it up after a restart.`,
  )
  return 0
}

async function setupCodex(opts: { yes: boolean }): Promise<number> {
  if (!codexBin()) out(style.yellow('Codex (codex) was not found on PATH; writing its configuration anyway.'))
  const home = officematesHome()
  const p = planCodexSetup(installPlan(), home)
  if (!(await consent(describeCodexSetup(p, tildify), opts.yes))) {
    out('Nothing changed.')
    return 1
  }
  await withSetupLock(home, async () => applyCodexSetup(p, home))
  out(`${style.green('Done.')} Start Codex, open /hooks once and trust the officemates hooks.`)
  return 0
}

export async function run(argv: string[]): Promise<number> {
  const { values, positionals, help } = parseCommandArgs('setup', argv, OPTIONS, { maxPositionals: 1 })
  if (help || positionals.length === 0) {
    out(HELP)
    return help ? 0 : 2
  }
  const target = positionals[0]
  if (values.scope !== undefined && values.scope !== 'user') {
    throw new UsageError(
      `--scope ${values.scope} is not supported: setup changes your user configuration. For one project, use the plugin or \`officemates claude\`.`,
      'setup',
    )
  }
  if (target === 'claude')
    return setupClaude({ yes: values.yes === true, allowTools: values['no-allow'] !== true })
  if (target === 'codex') return setupCodex({ yes: values.yes === true })
  throw new UsageError(`unknown setup target '${target}' (use claude or codex)`, 'setup')
}
