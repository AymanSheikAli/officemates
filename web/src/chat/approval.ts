// What an approval card shows and may offer. Pure.

import { requestFields, showsEverything } from '../../../src/shared/approval'
import type { Approval, ApprovalField } from '../../../src/shared/protocol'

export interface Field {
  name: string
  value: string
  /** What is missing from the value. */
  missing: string | null
}

export interface Card {
  /** Completes "api wants to ...". */
  wants: string
  fields: Field[]
  /** Why it cannot be allowed here. Null: it can. */
  blocked: string | null
  /** Where it can be answered as well. */
  also: string | null
  reasons: string[]
  /** What to run on the agent's computer to decide it there. */
  command: string | null
}

const WANTS: Record<string, string> = {
  Bash: 'run a command',
  PowerShell: 'run a command',
  Write: 'write a file',
  Edit: 'change a file',
  MultiEdit: 'change a file',
  NotebookEdit: 'change a notebook',
  Read: 'read a file',
  WebFetch: 'open a web page',
  WebSearch: 'search the web',
  apply_patch: 'change files',
  AskUserQuestion: 'ask you something',
  EnterPlanMode: 'make a plan first',
  ExitPlanMode: 'start on its plan',
}

function wants(tool: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  if (mcp) return `use ${mcp[2]} of ${(mcp[1] as string).replace(/^plugin_/, '')}`
  return WANTS[tool] ?? `use ${tool}`
}

function shown(f: ApprovalField): Field {
  const of = (n: number) => n.toLocaleString('en')
  let missing: string | null = null
  if (f.redacted) missing = 'A secret is hidden in it.'
  else if (f.truncated)
    missing =
      f.length > f.value.length
        ? `Only the first ${of(f.value.length)} of ${of(f.length)} characters are shown.`
        : 'The end is missing.'
  return { name: f.name, value: f.value, missing }
}

/** All that comes with a question the office cannot answer: one line, such as the path of a file. */
function oneLine(a: Approval): Field[] {
  const lead = `${a.tool}: `
  const value = a.summary.startsWith(lead) ? a.summary.slice(lead.length).trim() : ''
  // For the other tools the line only names the tool again.
  return value && WANTS[a.tool] && value !== a.tool ? [{ name: 'summary', value, missing: null }] : []
}

const ON_MACHINE = /^Only (.+?) can allow this: (officemates approvals allow p_[0-9a-z]+)/

export function describeApproval(a: Approval, machine: string): Card {
  const there = a.reasons.map((r) => ON_MACHINE.exec(r)?.[2]).find((c) => c !== undefined)
  let blocked: string | null = null
  if (there) blocked = `${machine} is set up to decide this itself. Run this on it:`
  else if (a.kind === 'terminal') blocked = `It asks in its own window on ${machine}. Answer it there.`
  else if (!showsEverything(a))
    blocked = a.inWindow
      ? `You cannot allow this here, because the card does not show all of it. Its own window on ${machine} asks as well.`
      : `You cannot allow this here, because the card does not show all of it. Deny it, or let it ask again on ${machine}.`
  const also =
    a.inWindow && !blocked ? `Its own window on ${machine} asks as well. The first answer counts.` : null
  const reasons = a.reasons
    .filter((r) => !ON_MACHINE.test(r))
    .map((r) => r.charAt(0).toUpperCase() + r.slice(1))
  const exact = requestFields(a).map(shown)
  const fields = exact.length === 0 && a.kind === 'terminal' ? oneLine(a) : exact
  const bare = exact.length === 0 && showsEverything(a)
  return {
    wants: bare ? `${wants(a.tool)}, with no input` : wants(a.tool),
    fields,
    blocked,
    also,
    reasons,
    command: there ?? null,
  }
}

/** What became of a settled request, for the history. */
export function outcomeOf(a: Approval): string {
  switch (a.resolution) {
    case 'allowed by operator':
      return 'You allowed it'
    case 'denied by operator':
      return a.decidedBy === 'system' ? 'Denied, because the office was paused' : 'You denied it'
    case 'answered in terminal':
      return 'Answered in its own window'
    case 'withdrawn by agent':
      return 'Not needed any more'
    case 'expired':
      return 'Nobody answered in time'
    case 'machine revoked':
      return 'The computer was removed'
  }
  if (a.status === 'allowed') return 'Allowed'
  if (a.status === 'denied') return 'Denied'
  return a.status === 'expired' ? 'Nobody answered in time' : 'Not needed any more'
}

/** The sign beside it: red only when somebody said no. That it was answered elsewhere or ran out is neither. */
export function signOf(a: Approval): 'yes' | 'no' | 'neither' {
  if (a.resolution === 'answered in terminal') return 'neither'
  return a.status === 'allowed' ? 'yes' : a.status === 'denied' ? 'no' : 'neither'
}
