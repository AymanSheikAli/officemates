import { reveal } from '../../shared/hidden'
import { ID_PATTERNS } from '../../shared/ids'
import type {
  ApprovalsDecideParams,
  ApprovalsDecideResult,
  ApprovalsListResult,
  LocalApprovalInfo,
} from '../../shared/ipc'
import { IpcCallError, type IpcClient } from '../../shared/ipc-client'
import { officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { connectDaemon, isJoined } from '../daemon-control'
import { CliError, confirm, isInteractive, out, style, UsageError } from '../ui'

const HELP = `Usage: officemates approvals [list] [--json]
       officemates approvals allow <id> [--yes]
       officemates approvals deny <id>

What resident agents on this computer need permission for waits here for you. With \`officemates allow
read\` (the default) only this computer decides: the office shows the request but cannot allow it. A
request nobody decides within 5 minutes counts as denied.

  list         show what waits, with the full tool input
  allow <id>   let it run (shows it again and asks first; --yes skips the question)
  deny <id>    refuse it

Run it in your own terminal: an agent that works on a message from others may not allow anything.`

/** Characters that change what a terminal shows are printed as [U+XXXX], so the input reads as it will run. */
export function revealHidden(text: string): string {
  return reveal(text)
    .map((piece) => ('text' in piece ? piece.text : style.yellow(`[${piece.hidden}]`)))
    .join('')
}

function indent(text: string, pad: string): string {
  return text
    .split('\n')
    .map((line) => `${pad}${revealHidden(line)}`)
    .join('\n')
}

function minutesLeft(expiresAt: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((expiresAt - now) / 1000))
  if (s < 60) return `${s} s`
  return `${Math.ceil(s / 60)} min`
}

/** One request in full: who, what, why, and every field of the tool input exactly as it will run. */
export function formatApproval(a: LocalApprovalInfo, now = Date.now()): string {
  const lines: string[] = []
  lines.push(
    `${style.bold(a.approvalId)}  ${a.agent ?? a.agentId} wants to use ${a.tool}  (denied in ${minutesLeft(a.expiresAt, now)} unless you decide)`,
  )
  if (a.reasons.length > 0) lines.push(`  Why it needs approval: ${revealHidden(a.reasons.join('; '))}`)
  if (a.triggeredByLabel || a.triggeredBy) {
    lines.push(`  After a message from: ${revealHidden(a.triggeredByLabel ?? a.triggeredBy ?? '')}`)
  }
  if (a.input) {
    const entries = Object.entries(a.input)
    if (entries.length === 0) lines.push('  Input: (none)')
    for (const [name, value] of entries) {
      lines.push(`  ${revealHidden(name)}:`)
      if (typeof value === 'string') lines.push(value === '' ? '    (empty)' : indent(value, '    '))
      else lines.push(indent(JSON.stringify(value, null, 2) ?? String(value), '    '))
    }
  } else {
    lines.push(
      style.yellow(
        a.inputChars !== undefined
          ? `  The input is too large to show here (${a.inputChars} characters). This is how the office shows it, cut and with secrets hidden:`
          : '  Officemates did not get the exact input. This is how the office shows it, cut and with secrets hidden:',
      ),
    )
    lines.push(indent(a.detail, '    '))
  }
  if (a.office) lines.push(style.dim('  The office may also decide this one (policy.remoteApprovals is on).'))
  lines.push(`  Allow: officemates approvals allow ${a.approvalId}`)
  lines.push(`  Deny:  officemates approvals deny ${a.approvalId}`)
  return lines.join('\n')
}

async function connect(home: string): Promise<IpcClient | undefined> {
  try {
    return (await connectDaemon(home, 'cli')).ipc
  } catch {
    return undefined
  }
}

function daemonError(e: unknown): never {
  if (e instanceof IpcCallError) throw new CliError(e.message)
  throw e
}

async function fetchList(ipc: IpcClient): Promise<ApprovalsListResult> {
  try {
    return await ipc.call<ApprovalsListResult>('approvals.list', {}, 10_000)
  } catch (e) {
    daemonError(e)
  }
}

async function list(home: string, json: boolean): Promise<number> {
  const ipc = await connect(home)
  if (!ipc) {
    if (json) out(JSON.stringify({ running: false, approvals: [] }, null, 2))
    else out('Nothing waits for a decision: the daemon is not running.')
    return 0
  }
  try {
    const res = await fetchList(ipc)
    if (json) {
      out(JSON.stringify({ running: true, ...res }, null, 2))
      return 0
    }
    if (res.approvals.length === 0) {
      out('Nothing waits for a decision on this computer.')
      return 0
    }
    const n = res.approvals.length
    out(`${n} ${n === 1 ? 'request waits' : 'requests wait'} for a decision on this computer.`)
    for (const a of res.approvals) {
      out('')
      out(formatApproval(a))
    }
    return 0
  } finally {
    ipc.close()
  }
}

async function decide(
  home: string,
  decision: 'allow' | 'deny',
  approvalId: string,
  yes: boolean,
): Promise<number> {
  const ipc = await connect(home)
  if (!ipc) {
    throw new CliError(
      `nothing waits for a decision under ${approvalId}: the daemon is not running`,
      1,
      'Run: officemates status',
    )
  }
  try {
    if (decision === 'allow' && !yes) {
      const waiting = (await fetchList(ipc)).approvals.find((a) => a.approvalId === approvalId)
      if (!waiting) {
        throw new CliError(
          `nothing waits for a decision under ${approvalId} (it was decided, it expired or the agent withdrew it)`,
          1,
          'See: officemates approvals list',
        )
      }
      // The office card may be cut or hide secrets: what is allowed here is shown in full first.
      out(formatApproval(waiting))
      out('')
      if (!isInteractive()) {
        throw new CliError(
          'nothing was allowed: there is no terminal to confirm in',
          1,
          `Run it in a terminal, or add --yes: officemates approvals allow ${approvalId} --yes`,
        )
      }
      if (!(await confirm('Allow it to run?'))) {
        out('Nothing was allowed.')
        return 1
      }
    }
    const params: ApprovalsDecideParams = { approvalId, decision, pid: process.pid }
    let res: ApprovalsDecideResult
    try {
      res = await ipc.call<ApprovalsDecideResult>('approvals.decide', params, 10_000)
    } catch (e) {
      daemonError(e)
    }
    const who = res.approval.agent ?? res.approval.agentId
    if (decision === 'allow') out(`Allowed: ${who} may now use ${res.approval.tool}.`)
    else out(`Denied: ${who} was told no.`)
    return 0
  } finally {
    ipc.close()
  }
}

export async function run(argv: string[]): Promise<number> {
  const { positionals, values, help } = parseCommandArgs(
    'approvals',
    argv,
    { json: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } },
    { maxPositionals: 2 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const [action = 'list', id] = positionals
  const home = officematesHome()
  if (!isJoined(home)) {
    throw new CliError(
      'this computer has not joined an office yet',
      1,
      'Run: officemates join <address> <code>',
    )
  }
  switch (action) {
    case 'list':
      if (id) throw new UsageError(`unexpected argument '${id}'`, 'approvals')
      return list(home, values.json === true)
    case 'allow':
    case 'deny':
      if (!id)
        throw new UsageError(
          `approvals ${action} needs the id that \`officemates approvals\` shows`,
          'approvals',
        )
      if (!ID_PATTERNS.approval.test(id))
        throw new UsageError(`'${id}' is not an approval id (they look like p_01jc...)`, 'approvals')
      return decide(home, action, id, values.yes === true)
    default:
      throw new UsageError(`unknown approvals command '${action}' (use list, allow or deny)`, 'approvals')
  }
}
