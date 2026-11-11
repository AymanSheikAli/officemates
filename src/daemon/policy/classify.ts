import type { Level } from '../../shared/protocol'

// CONTRACT STUB: the policy builder replaces the bodies; the exported names and types are fixed.

export type ToolCategory = 'read' | 'write' | 'exec' | 'network' | 'officemates' | 'unknown'

export interface ClassifyContext {
  cwd: string
  /** Git root of cwd, or cwd. Writes outside it are risky. */
  projectRoot: string
  home: string
}

export interface ToolCall {
  toolName: string
  /** Tool input fields as received (Bash: command; Edit/Write/Read: file_path; WebFetch: url; ...). */
  input: Record<string, unknown>
}

export interface Classification {
  category: ToolCategory
  risky: boolean
  reasons: string[]
}

export function classify(_call: ToolCall, _ctx: ClassifyContext): Classification {
  return { category: 'unknown', risky: true, reasons: ['classifier not implemented'] }
}

/** observe: anything but read/officemates (or risky) needs approval; collaborate: risky only; trusted: never. */
export function needsApproval(c: Classification, level: Level): boolean {
  if (level === 'trusted') return false
  if (level === 'observe') return c.risky || (c.category !== 'read' && c.category !== 'officemates')
  return c.risky
}
