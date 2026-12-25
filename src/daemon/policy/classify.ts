// The classifier behind the policy gate. In: one tool call of an agent and what is known about its session. Out: a
// category, the reasons to ask a person first (none means not risky), whether private data enters the conversation
// (taint) and which files are written. It never runs anything and reads no files, only the text of the call.
//
// 1. tools/ picks the review for the tool. File tools go straight to files/, MCP tools are judged by their name.
// 2. For a shell command, shell/ parses the text and commands/walk.ts goes through it command by command.
// 3. commands/argv.ts takes one command: wrappers off (sudo, xargs), then its rule, then the checks for all commands.
// 4. rules/ holds one table of programs per family. code/ reviews code given to an interpreter.
//
// To add a rule: write a function that takes a Call and calls add(st, reason), and list it with its program in the
// table of the family in rules/. A new family also goes into rules/index.ts. Add a test for each command.
//
// This is a list of rules, not a sandbox: a command nobody thought of gets through. With the level "observe" every
// call that is not provably a read asks, so that is the safe setting.

import type { Level } from '../../shared/protocol'
import { walker } from './commands/walk'
import { normalizeCtx } from './files/paths'
import { MAX_REASONS, MAX_WRITES, REASON_MAX } from './limits'
import { scrub } from './scrub'
import { newState } from './state'
import { clip } from './text'
import { classifyBuiltin } from './tools/builtin'
import { classifyMcp, isOfficematesTool } from './tools/mcp'
import type { Classification, ClassifyContext, Ctx, State, ToolCall, ToolCategory } from './types'

export { OFFICEMATES_TOOLS } from './tools/mcp'
export type { Classification, ClassifyContext, Installed, ToolCall, ToolCategory } from './types'

export function classify(call: ToolCall, ctx: ClassifyContext): Classification {
  try {
    return review(call, normalizeCtx(ctx))
  } catch {
    // Fail closed: a classifier bug must not wave a peer-requested action through.
    return { category: 'unknown', risky: true, reasons: ['Could not analyse this tool call'] }
  }
}

/** observe: anything but read/officemates (or risky) needs approval; collaborate: risky only; trusted: never. */
export function needsApproval(c: Classification, level: Level): boolean {
  if (level === 'trusted') return false
  if (level === 'observe') return c.risky || (c.category !== 'read' && c.category !== 'officemates')
  return c.risky
}

function review(call: ToolCall, ctx: Ctx): Classification {
  const tool = typeof call.toolName === 'string' ? call.toolName : ''
  const input = call.input && typeof call.input === 'object' ? call.input : {}
  if (isOfficematesTool(tool)) return { category: 'officemates', risky: false, reasons: [] }
  const st = newState(ctx, walker)
  const category = tool.startsWith('mcp__') ? classifyMcp(tool, input, st) : classifyBuiltin(tool, input, st)
  return finish(category, st)
}

/**
 * Turns the notes of a review into the answer. The operator reads the reasons on the approval card and the agent
 * gets them from the hook, so they are short plain sentences and are scrubbed once more.
 */
function finish(category: ToolCategory, st: State): Classification {
  const reasons: string[] = []
  for (const r of st.reasons) {
    const clean = clip(scrub(r).text, REASON_MAX)
    if (!reasons.includes(clean)) reasons.push(clean)
    if (reasons.length >= MAX_REASONS) break
  }
  const c: Classification = { category, risky: reasons.length > 0, reasons }
  if (st.taint) c.taint = st.taint
  if (st.writes.size > 0) {
    c.writes = [...st.writes].slice(0, MAX_WRITES).map(([path, content]) => ({ path, content }))
  }
  return c
}
