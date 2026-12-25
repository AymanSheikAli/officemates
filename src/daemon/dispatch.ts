import { OfficematesError } from '../shared/errors'
import {
  AgentRegisterParamsSchema,
  AgentUnregisterParamsSchema,
  ApprovalsDecideParamsSchema,
  ApprovalsListParamsSchema,
  HelloParamsSchema,
  type HelloResult,
  HookParamsSchema,
  type HookResult,
  ListenParamsSchema,
  ResidentWaitParamsSchema,
  ToolParamsSchema,
} from '../shared/ipc'
import { VERSION } from '../shared/version'
import type { DaemonCore } from './core'
import { HookHandlers } from './hooks'
import type { IpcConn, IpcDispatch } from './ipc-server'
import { NOOP } from './outputs'
import { residentWait } from './resident-wait'
import { ToolHandlers } from './tools'

// IPC method table. Every request is validated with zod (the socket is a trust boundary even though
// only this user can reach it). Hook and listen calls never fail: a broken Officemates must not break
// the agent session, so errors there become quiet no-ops.

const QUIET: HookResult = { exitCode: 0 }

function requireCli(conn: IpcConn, what: string): void {
  if (conn.client !== 'cli') throw new OfficematesError('forbidden', `only the officemates CLI may ${what}`)
}

export function createDispatch(core: DaemonCore, onShutdown: () => void): IpcDispatch {
  const hooks = new HookHandlers(core)
  const tools = new ToolHandlers(core)
  const log = core.log

  return async (method: string, params: unknown, conn: IpcConn): Promise<unknown> => {
    switch (method) {
      case 'hello': {
        const p = HelloParamsSchema.parse(params)
        conn.client = p.client
        return {
          daemonVersion: VERSION,
          deviceId: core.identity.deviceId,
          machine: core.machine,
          hubUrl: core.config.hubUrl,
          connected: core.link.connected,
        } satisfies HelloResult
      }
      case 'agent.register':
        return core.register(AgentRegisterParamsSchema.parse(params), conn)
      case 'agent.unregister': {
        const p = AgentUnregisterParamsSchema.parse(params)
        core.unregister(p.agentId, conn)
        return {}
      }
      case 'tool':
        return tools.call(ToolParamsSchema.parse(params), conn)
      case 'hook': {
        const parsed = HookParamsSchema.safeParse(params)
        if (!parsed.success) {
          log.warn('invalid hook call ignored', { issue: parsed.error.issues[0]?.message })
          return { exitCode: 0, stdout: NOOP } satisfies HookResult
        }
        try {
          return await hooks.hook(parsed.data, conn)
        } catch (e) {
          log.error('hook handler failed; answering with a no-op', {
            event: parsed.data.event,
            error: e instanceof Error ? (e.stack ?? e.message) : String(e),
          })
          return { exitCode: 0, stdout: NOOP } satisfies HookResult
        }
      }
      case 'listen': {
        const parsed = ListenParamsSchema.safeParse(params)
        if (!parsed.success) return QUIET
        try {
          return await hooks.listen(parsed.data, conn)
        } catch (e) {
          // The daemon is stopping: the listener has to know, so that it comes back to the next one.
          if (e instanceof OfficematesError && e.code === 'unavailable') throw e
          log.error('listener failed', { error: e instanceof Error ? e.message : String(e) })
          return QUIET
        }
      }
      case 'resident.wait': {
        const p = ResidentWaitParamsSchema.parse(params)
        return residentWait(core, p.agentId, p.timeoutMs, conn)
      }
      case 'status':
        return core.statusReport()
      // Decisions on this machine: only the officemates CLI (an agent's MCP server, hooks or a resident
      // runner never decide).
      case 'approvals.list':
        requireCli(conn, 'list approvals')
        ApprovalsListParamsSchema.parse(params ?? {})
        return core.listApprovals()
      case 'approvals.decide':
        requireCli(conn, 'decide approvals')
        return core.decideApproval(ApprovalsDecideParamsSchema.parse(params))
      case 'shutdown':
        if (conn.client === 'mcp' || conn.client === 'hook' || conn.client === 'resident') {
          throw new OfficematesError('forbidden', 'only the CLI may stop the daemon')
        }
        log.info('shutdown requested over IPC')
        onShutdown()
        return { ok: true }
      default:
        throw new OfficematesError('not_found', `unknown method ${method}`)
    }
  }
}
