import { rmSync } from 'node:fs'
import { officematesHome } from '../shared/paths'
import {
  type GateHealth,
  gateDownReason,
  gateFilePath,
  gateHealth,
  PURE_READ_TOOLS,
  readGateFile,
} from './gate-file'

// The guard: a PreToolUse command hook that stands in when the gate of a session with colleague text does not
// run any more (see gate-file.ts). It asks nobody and never says yes: it refuses, or has nothing to say.

/** A gate that only fell behind (the computer slept, the daemon restarts) gets this long to catch up. */
const CATCH_UP_MS = 5_000
const LOOK_EVERY_MS = 250

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Down = Exclude<GateHealth, { up: true }>['why']

/** Why the gate is down for this conversation, or undefined when it runs or there is nothing to gate. */
function gateDown(path: string, sessionId: unknown): Down | undefined {
  const file = readGateFile(path)
  if (file === undefined) return undefined
  // The file is about a conversation this process has left (/clear while its server was gone).
  if (file !== 'damaged' && file.sessionId && typeof sessionId === 'string' && file.sessionId !== sessionId)
    return undefined
  const health = gateHealth(file)
  return health.up ? undefined : health.why
}

/** What to answer Claude Code: the refusal, or undefined to stay out of it. A payload nobody can read is refused. */
export async function guardAnswer(
  payload: Record<string, unknown> | undefined,
  claudePid: number,
  catchUpMs = CATCH_UP_MS,
): Promise<string | undefined> {
  if (PURE_READ_TOOLS.has(String(payload?.tool_name))) return undefined
  const path = gateFilePath(officematesHome(), claudePid)
  const until = Date.now() + catchUpMs
  let why = gateDown(path, payload?.session_id)
  while (why !== undefined && why !== 'mcp-gone' && Date.now() < until) {
    await sleep(LOOK_EVERY_MS)
    why = gateDown(path, payload?.session_id)
  }
  if (why === undefined) return undefined
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: gateDownReason(why),
    },
  })
}

/** The conversation is over (exit, /clear): nothing of it is left to guard. */
export function forgetGate(sessionId: unknown, claudePid: number): void {
  const path = gateFilePath(officematesHome(), claudePid)
  const file = readGateFile(path)
  if (file !== undefined && file !== 'damaged' && file.sessionId === sessionId) rmSync(path, { force: true })
}
