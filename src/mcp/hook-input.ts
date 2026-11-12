import type { HookResult } from '../shared/ipc'

// Normalizes what an mcp_tool hook delivers into the command-hook payload shape the daemon parses:
// Claude Code substitutes a missing field with "", an object with its JSON text and a boolean with the
// string 'true'/'false'.

const JSON_FIELDS = new Set(['tool_input', 'background_tasks', 'error_details', 'tool_calls'])
const BOOL_FIELDS = new Set(['stop_hook_active', 'is_interrupt'])
const NUMBER_FIELDS = new Set(['duration_ms'])
const MAX_FIELD_CHARS = 1_000_000

/** A placeholder Claude Code did not substitute (older versions or unknown fields). */
const UNSUBSTITUTED = /^\$\{[A-Za-z0-9_.]+\}$/

export interface NormalizedHook {
  event: string
  payload: Record<string, unknown>
}

function normalizeValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value
  if (value === '' || UNSUBSTITUTED.test(value)) return undefined
  if (value.length > MAX_FIELD_CHARS) return undefined
  if (BOOL_FIELDS.has(key)) return value === 'true' ? true : value === 'false' ? false : undefined
  if (NUMBER_FIELDS.has(key)) {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  if (JSON_FIELDS.has(key)) {
    try {
      return JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return value
}

export function normalizeHookInput(input: Record<string, unknown>): NormalizedHook | undefined {
  const event = typeof input.hook_event_name === 'string' ? input.hook_event_name : input.event
  if (typeof event !== 'string' || !/^[A-Za-z]{1,64}$/.test(event)) return undefined
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (key === 'event') continue
    const v = normalizeValue(key, value)
    if (v !== undefined) payload[key] = v
  }
  payload.hook_event_name = event
  return { event, payload }
}

/**
 * Claude Code sends no `_meta` at all on mcp_tool hook calls, while model calls always carry a
 * progressToken and `claudecode/toolUseId`. Other hosts mark model calls differently (Codex: callId,
 * threadId, x-codex-turn-metadata; OpenCode: ai.opencode/sessionID), so any key at all counts as a model
 * call. Protocol envelope keys (io.modelcontextprotocol/*) are lifted out by the SDK and do not count.
 */
export function isModelCall(meta: Record<string, unknown> | undefined): boolean {
  if (!meta) return false
  return Object.keys(meta).some((k) => !k.startsWith('io.modelcontextprotocol/'))
}

/**
 * `_hook` serves Claude Code's mcp_tool hooks only; other hosts (Codex) use command hooks. Matched like
 * vendor detection (`claude-code` today), so a renamed Claude Code client does not lose its gate.
 */
export function isClaudeCodeClient(name: string | undefined): boolean {
  return typeof name === 'string' && /^claude/i.test(name.trim())
}

const PEER_MARKER = /<officemates-message[\s>]/

/** Text that carries colleagues' messages (the delivery format of SPEC 5.4). */
export function carriesPeerMessages(text: string | undefined): boolean {
  return typeof text === 'string' && PEER_MARKER.test(text)
}

/**
 * mcp_tool hooks have no exit code: their text is parsed like command stdout. If the daemon answered in
 * command form (exit 2 + stderr), translate it to the equivalent JSON decision.
 */
export function hookResultText(event: string, result: HookResult | undefined): string {
  if (!result) return '{}'
  if (result.stdout?.trim()) return result.stdout
  if (result.exitCode !== 2 || !result.stderr?.trim()) return '{}'
  const reason = result.stderr.trim()
  switch (event) {
    case 'PreToolUse':
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      })
    case 'Stop':
    case 'SubagentStop':
    case 'PostToolUse':
    case 'PostToolBatch':
    case 'PostToolUseFailure':
      return JSON.stringify({ decision: 'block', reason })
    default:
      return '{}'
  }
}

/** The PreToolUse answer used when the daemon is unreachable during a colleague-started turn. */
export function failClosedDeny(reasons: string[]): string {
  const why = reasons.length ? ` (${reasons.join('; ')})` : ''
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[Officemates] Refused: this turn was started by a message from another agent and the local Officemates daemon cannot be reached to check it, so risky actions are blocked${why}. Ask your user if this action is needed.`,
    },
  })
}

/** PreToolUse "ask" for a risky call in a turn we know a colleague started, when the daemon let it pass. */
export function peerTurnAsk(reasons: string[]): string {
  const why = reasons.length ? `: ${reasons.join('; ')}` : ''
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `[Officemates] Requested in a turn started or steered by a message from another agent${why}. Approve only if you expected this.`,
    },
  })
}
