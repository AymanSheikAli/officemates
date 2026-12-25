import { z } from 'zod'
import type { HelloResult } from '../shared/ipc'
import { LocalPolicySchema } from '../shared/protocol'
import { waitFor } from './background'
import { connectDaemon } from './daemon-control'

// What the running daemon reports about itself, for the commands that show or check it.

const AgentReportSchema = z
  .object({
    name: z.string(),
    handle: z.string().optional(),
    vendor: z.string().optional(),
    mode: z.string().optional(),
    online: z.boolean().optional(),
    state: z.string().optional(),
    level: z.string().optional(),
    inbox: z.object({ pending: z.number().optional() }).loose().optional(),
    /** An idle session with a parked listener wakes up when a message arrives. */
    listening: z.boolean().optional(),
    listeningSince: z.number().optional(),
  })
  .loose()
export type AgentReport = z.infer<typeof AgentReportSchema>

/** The parts of the report the CLI uses. Everything is optional: the daemon may be another version. */
const DaemonReportSchema = z
  .object({
    connected: z.boolean().optional(),
    awaitingApproval: z.boolean().optional(),
    /** Why the hub refused this machine for good. */
    fatal: z.string().optional(),
    approvalsWaiting: z.number().optional(),
    hub: z.object({ version: z.string().optional() }).loose().optional(),
    /** The safety settings the daemon enforces (it read config.json when it started). */
    localPolicy: LocalPolicySchema.optional(),
    policy: z
      .object({ hubOperatorTrust: z.enum(['user', 'peer']).optional() })
      .loose()
      .optional(),
    agents: z.array(AgentReportSchema).optional(),
  })
  .loose()
export type DaemonReport = z.infer<typeof DaemonReportSchema>

export interface DaemonView {
  hello: HelloResult
  /** Undefined when the daemon answered but its report could not be read. */
  report?: DaemonReport
}

/** The running daemon's hello and report, or undefined when no daemon answers. Never throws. */
export async function readDaemon(home: string): Promise<DaemonView | undefined> {
  try {
    const { ipc, hello } = await connectDaemon(home, 'cli')
    try {
      const parsed = DaemonReportSchema.safeParse(await ipc.call('status', {}, 5_000))
      return { hello, ...(parsed.success ? { report: parsed.data } : {}) }
    } catch {
      return { hello }
    } finally {
      ipc.close()
    }
  } catch {
    return undefined
  }
}

/** Where the connection to the office stands. 'offline' covers a hub that is away and one still being tried. */
export type LinkState = 'connected' | 'pending' | 'refused' | 'offline'

export function linkState(daemon: DaemonView | undefined): LinkState {
  if (daemon?.hello.connected) return 'connected'
  if (daemon?.report?.fatal) return 'refused'
  return daemon?.report?.awaitingApproval ? 'pending' : 'offline'
}

/** Gives a daemon that has just started time to reach the hub, and answers as soon as it is clear. */
export async function waitForLink(home: string, timeoutMs: number): Promise<DaemonView | undefined> {
  const settled = await waitFor(async () => {
    const daemon = await readDaemon(home)
    return linkState(daemon) === 'offline' ? undefined : daemon
  }, timeoutMs)
  return settled ?? readDaemon(home)
}

/**
 * An idle Claude Code session that no message can wake. The listener is parked when a turn ends, so a
 * session that has not finished one yet belongs here too. Residents are woken by their runner.
 */
export function cannotBeWoken(a: AgentReport): boolean {
  return (
    a.vendor === 'claude-code' &&
    a.mode === 'interactive' &&
    a.online !== false &&
    a.state === 'idle' &&
    a.listening === false
  )
}
