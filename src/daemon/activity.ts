import { isAbsolute, relative } from 'node:path'
import { LIMITS } from '../shared/limits'
import { isOperatorName } from '../shared/operator-name'
import type { Activity } from '../shared/protocol'
import { OFFICEMATES_TOOLS } from './policy/classify'

// What the office shows above a working agent. Labels pass through the secret scrubber and the
// machine's shareActivity setting before they leave the machine.

export type ShareActivity = 'full' | 'kind-only' | 'off'

const OFFICEMATES_TOOL = /^mcp__(?:plugin_officemates_)?officemates__([A-Za-z0-9_]+)$/

/**
 * `ask`, `send`, ... when the tool is one of ours, in either install form. Only our own tool names count:
 * another tool under a server called officemates is not ours and gets no exemption.
 */
export function officematesToolName(toolName: string): string | undefined {
  const name = OFFICEMATES_TOOL.exec(toolName)?.[1]
  return name !== undefined && OFFICEMATES_TOOLS.has(name) ? name : undefined
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function shortPath(p: string, cwd: string): string {
  if (!isAbsolute(p)) return p
  const rel = relative(cwd, p)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : p
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Raw (unscrubbed) activity for a tool call. */
export function activityFor(toolName: string, input: Record<string, unknown>, cwd: string): Activity {
  const ours = officematesToolName(toolName)
  if (ours) {
    const to = isOperatorName(str(input.to) ?? '') ? 'the operator' : str(input.to)
    switch (ours) {
      case 'ask':
        return { kind: 'message', label: to ? `asking ${to}` : 'asking a colleague' }
      case 'send':
        return { kind: 'message', label: to ? `messaging ${to}` : 'messaging' }
      case 'reply':
        return { kind: 'message', label: 'replying' }
      case 'meeting':
        return { kind: 'message', label: `meeting ${str(input.action) ?? ''}`.trim() }
      case 'inbox':
        return { kind: 'message', label: 'reading messages' }
      case 'artifact':
        return { kind: 'message', label: `artifact ${str(input.action) ?? ''}`.trim() }
      default:
        return { kind: 'message', label: ours }
    }
  }
  switch (toolName) {
    case 'Bash':
    case 'PowerShell':
      return { kind: 'bash', label: oneLine(str(input.command) ?? '', 4000) }
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const p = str(input.file_path) ?? str(input.notebook_path) ?? ''
      return { kind: 'edit', label: shortPath(p, cwd) }
    }
    case 'Read':
    case 'NotebookRead': {
      const p = str(input.file_path) ?? str(input.notebook_path) ?? ''
      return { kind: 'read', label: shortPath(p, cwd) }
    }
    case 'Grep':
    case 'Glob':
      return { kind: 'search', label: str(input.pattern) ?? '' }
    case 'LS':
      return { kind: 'read', label: shortPath(str(input.path) ?? '', cwd) }
    case 'WebFetch':
      return { kind: 'web', label: hostOf(str(input.url) ?? '') }
    case 'WebSearch':
      return { kind: 'web', label: str(input.query) ?? '' }
    case 'Task':
    case 'Agent':
      return {
        kind: 'think',
        label: `subagent: ${str(input.description) ?? str(input.subagent_type) ?? ''}`.trim(),
      }
    case 'TodoWrite':
      return { kind: 'think', label: 'planning' }
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName)
  if (mcp?.[1] && mcp[2]) return { kind: 'tool', label: `${mcp[1].replace(/^plugin_/, '')}.${mcp[2]}` }
  return { kind: 'tool', label: toolName }
}

/** One line about a call for the person who decides about it: a path, the start of a command, a question. */
export function callSummary(toolName: string, input: Record<string, unknown>, cwd: string): string {
  if (toolName !== 'AskUserQuestion') return activityFor(toolName, input, cwd).label
  const first: unknown = Array.isArray(input.questions) ? input.questions[0] : undefined
  const question =
    typeof first === 'object' && first !== null && 'question' in first ? first.question : undefined
  return str(question) ?? ''
}

/**
 * Applies shareActivity and the scrubber. undefined means "send no activity at all". Labels are scrubbed
 * before they are cut, so a cut can never leave half a secret that the patterns no longer recognise.
 */
export function shareableActivity(
  activity: Activity,
  level: ShareActivity,
  scrubText: (s: string) => string,
): Activity | undefined {
  if (level === 'off') return undefined
  if (level === 'kind-only') return { kind: activity.kind, label: '' }
  const max = activity.kind === 'bash' ? 60 : LIMITS.ACTIVITY_LABEL_MAX
  const label = oneLine(scrubText(activity.label), max)
  return { kind: activity.kind, label }
}
