import { OfficematesError } from '../shared/errors'
import { ID_PATTERNS } from '../shared/ids'
import type { HookParams } from '../shared/ipc'
import type { DaemonCore } from './core'
import type { IpcConn } from './ipc-server'
import type { HookInput } from './payload'
import type { LocalAgent } from './registry'

// Which agent a hook belongs to. The session's own MCP server says it; a command hook is matched by its
// environment, its session or the process that started it.

export function toPid(v: string | undefined): number | undefined {
  if (!v || !/^\d+$/.test(v)) return undefined
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 1 ? n : undefined
}

/** `create`: a session nobody registered yet becomes an agent without tools. */
export function agentOfHook(
  core: DaemonCore,
  params: HookParams,
  input: HookInput,
  create: boolean,
  conn: IpcConn,
): LocalAgent | undefined {
  const reg = core.registry
  if (params.agentId) {
    // mcp_tool: the MCP server is a child of the runtime, so its ppid is the runtime pid.
    const hints: { cwd?: string; runtimePid?: number; sessionId?: string } = { runtimePid: params.ppid }
    if (input.cwd) hints.cwd = input.cwd
    if (input.sessionId) hints.sessionId = input.sessionId
    const known = reg.get(params.agentId)
    const a = known ?? core.adoptKnownAgent(params.agentId, hints)
    if (a) {
      if (!known && params.via === 'mcp_tool') {
        // The daemon restarted under a running session: its MCP server owns the agent again.
        a.tools = true
        a.owners.add(conn)
      }
      if (!a.online) void core.goOnline(a)
      return a
    }
  }
  const envId = params.env.OFFICEMATES_AGENT_ID
  if (envId && ID_PATTERNS.agent.test(envId)) {
    const a = reg.get(envId) ?? core.adoptKnownAgent(envId, input.cwd ? { cwd: input.cwd } : {})
    if (a) return a
  }
  const bySession = reg.findBySession(input.sessionId)
  if (bySession?.online) return bySession
  const claudePid = toPid(params.env.CLAUDE_PID)
  const runtime =
    claudePid !== undefined ? { pid: claudePid, start: core.startOf(claudePid) } : core.runtimeOf(params.ppid)
  const byRuntime = runtime ? reg.findByRuntime(runtime.pid, runtime.start) : undefined
  if (byRuntime) return byRuntime
  if (bySession) return bySession
  if (!create) return undefined
  const cwd = input.cwd ?? params.env.CLAUDE_PROJECT_DIR
  if (!cwd) return undefined
  const { OFFICEMATES_AGENT_NAME: nameHint, OFFICEMATES_AGENT_ROLE: roleHint } = params.env
  try {
    const agent = core.createAgent({
      vendor: params.vendor,
      cwd,
      tools: false,
      mode: 'interactive',
      ...(nameHint ? { nameHint } : {}),
      ...(roleHint ? { roleHint } : {}),
      ...(runtime ? { runtimePid: runtime.pid } : {}),
      ...(runtime?.start ? { runtimeStart: runtime.start } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    })
    void core.goOnline(agent)
    return agent
  } catch (e) {
    if (!(e instanceof OfficematesError))
      core.log.warn('could not create a hook-only agent', { error: String(e) })
    return undefined
  }
}
