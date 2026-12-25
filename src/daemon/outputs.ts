// The JSON that Claude Code expects from a hook, one function for each answer (see its hooks reference).
// An empty object is a no-op for every event.

export const NOOP = '{}'

export type ContextEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PostToolUse'
  | 'PostToolBatch'
  | 'Stop'
  | 'SubagentStart'

/** additionalContext for the model plus an optional short line shown to the user. */
export function contextOutput(
  event: ContextEvent,
  additionalContext: string,
  systemMessage?: string,
): string {
  const out: Record<string, unknown> = { hookSpecificOutput: { hookEventName: event, additionalContext } }
  if (systemMessage) out.systemMessage = systemMessage
  return JSON.stringify(out)
}

export function preToolUseOutput(decision: 'allow' | 'deny' | 'ask', reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  })
}

export function permissionRequestOutput(behavior: 'allow' | 'deny', message?: string): string {
  const decision: Record<string, unknown> = { behavior }
  if (behavior === 'deny' && message) decision.message = message
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } })
}
