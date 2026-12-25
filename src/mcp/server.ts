import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { format } from 'node:util'
import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { errorMessage } from '../shared/errors'
import type { AgentRegisterParams } from '../shared/ipc'
import { IpcCallError } from '../shared/ipc-client'
import { createLogger, type Logger } from '../shared/log'
import { homePaths, officematesHome } from '../shared/paths'
import { AgentIdSchema, type Vendor } from '../shared/protocol'
import { VERSION } from '../shared/version'
import { type ClientInfo, ClientInfoSniffer, detectVendor } from './client-info'
import { PeerTurnCache } from './gate-cache'
import { GateMarker } from './gate-marker'
import { carriesPeerMessages, isClaudeCodeClient, isModelCall } from './hook-input'
import { HookForwarder } from './hooks'
import { buildInstructions } from './instructions'
import { DaemonSession } from './session'
import {
  clampResult,
  forwardArgs,
  HOOK_TOOL_DESCRIPTION,
  TOOL_DEFS,
  TOOL_SCHEMAS,
  type ToolName,
  waitSecondsOf,
} from './tools'

export const SERVER_NAME = 'officemates'

/** How long the opening handshake waits for the daemon registration (it shapes the instructions). */
const REGISTER_WAIT_MS = 3_000
/** How long a tool call waits for a (re)connecting daemon before answering with an error. */
const READY_WAIT_MS = 8_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const ToolResultSchema = z.object({ text: z.string(), isError: z.boolean().optional() }).loose()

type TextResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const textResult = (text: string, isError = false): TextResult =>
  isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }

/** Minimal view of the SDK's per-request context that the handlers use. */
interface RequestCtx {
  mcpReq: {
    _meta?: Record<string, unknown>
    /** 2026-07-28 protocol: per-request envelope (clientInfo, protocol version) lifted out of _meta. */
    envelope?: Record<string, unknown>
    signal: AbortSignal
    notify: (n: { method: string; params?: Record<string, unknown> }) => Promise<void>
  }
}

export interface McpServerOptions {
  env?: NodeJS.ProcessEnv
  home?: string
  stdin?: Readable
  stdout?: Writable
}

function clip(value: string | undefined, max: number): string | undefined {
  return value ? value.slice(0, max) : undefined
}

export function registerParams(info: ClientInfo | undefined, env: NodeJS.ProcessEnv): AgentRegisterParams {
  const agentId = env.OFFICEMATES_AGENT_ID
  const params: AgentRegisterParams = {
    vendor: detectVendor(info, env),
    cwd: process.cwd().slice(0, 4096),
    pid: process.pid,
    ppid: process.ppid,
    // Claude Code spawns stdio servers directly, so the parent is the agent runtime. The daemon
    // falls back to walking the ancestry when it is not (npx or shell wrappers).
    runtimePid: process.ppid,
  }
  const sessionId = clip(env.CLAUDE_CODE_SESSION_ID, 100)
  if (sessionId) params.sessionId = sessionId
  const projectDir = clip(env.CLAUDE_PROJECT_DIR, 4096)
  if (projectDir) params.projectDir = projectDir
  if (info) {
    params.clientName = info.name.slice(0, 100)
    if (info.version) params.clientVersion = info.version.slice(0, 40)
  }
  const nameHint = clip(env.OFFICEMATES_AGENT_NAME, 100)
  if (nameHint) params.nameHint = nameHint
  const roleHint = clip(env.OFFICEMATES_AGENT_ROLE, 200)
  if (roleHint) params.roleHint = roleHint
  if (agentId && AgentIdSchema.safeParse(agentId).success) params.agentId = agentId
  return params
}

/** stdout carries the MCP protocol only: anything printed by accident goes to stderr. */
function protectStdout(): void {
  const toStderr = (...args: unknown[]) => {
    process.stderr.write(`${format(...args)}\n`)
  }
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
}

interface HandlerDeps {
  session: DaemonSession
  cache: PeerTurnCache
  log: Logger
  hooks: HookForwarder
  /** clientInfo.name from the opening handshake, when seen. */
  clientName: () => string | undefined
  progressMs: number
}

function startProgress(ctx: RequestCtx, seconds: number, everyMs: number): () => void {
  const token = ctx.mcpReq._meta?.progressToken
  if (token === undefined || seconds <= 0) return () => {}
  let progress = 0
  const timer = setInterval(() => {
    // Progress after an abort makes Claude Code drop the connection, so stop the moment it fires.
    if (ctx.mcpReq.signal.aborted) {
      clearInterval(timer)
      return
    }
    progress++
    ctx.mcpReq
      .notify({
        method: 'notifications/progress',
        params: { progressToken: token, progress, message: 'Waiting for colleagues' },
      })
      .catch(() => {})
  }, everyMs)
  timer.unref()
  return () => clearInterval(timer)
}

async function callTool(
  deps: HandlerDeps,
  name: ToolName,
  args: Record<string, unknown>,
  ctx: RequestCtx,
): Promise<TextResult> {
  const { session, cache, log } = deps
  if (!(await session.whenReady(READY_WAIT_MS))) return textResult(session.unavailableReason(), true)
  const agentId = session.agentId
  if (!agentId) return textResult(session.unavailableReason(), true)
  const waitSeconds = waitSecondsOf(name, args)
  const params = { agentId, name, args: forwardArgs(name, args) }
  const toolUseId = ctx.mcpReq._meta?.['claudecode/toolUseId']
  try {
    let raw: unknown
    if (waitSeconds > 0) {
      const stop = startProgress(ctx, waitSeconds, deps.progressMs)
      try {
        raw = await session.callDedicated('tool', params, waitSeconds * 1000 + 15_000, ctx.mcpReq.signal)
      } finally {
        stop()
      }
    } else {
      raw = await session.call('tool', params, 30_000)
    }
    const parsed = ToolResultSchema.safeParse(raw)
    if (!parsed.success) return textResult('Officemates error: the daemon sent an unexpected answer.', true)
    const { text, isError } = parsed.data
    // Messages read through a tool make the rest of this turn colleague-influenced.
    if (carriesPeerMessages(text)) cache.markPeer(cache.promptOfToolUse(toolUseId))
    return textResult(clampResult(text), isError === true)
  } catch (e) {
    if (ctx.mcpReq.signal.aborted) return textResult('Cancelled.', true)
    if (e instanceof IpcCallError && e.code === 'unavailable')
      return textResult(session.unavailableReason(), true)
    log.warn('tool call failed', { tool: name, error: errorMessage(e) })
    return textResult(`Officemates error: ${errorMessage(e)}`, true)
  }
}

export function createOfficematesServer(deps: HandlerDeps, instructions: string): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION }, { instructions })
  for (const def of TOOL_DEFS) {
    const name = def.name
    server.registerTool(
      name,
      {
        title: def.title,
        description: def.description,
        inputSchema: TOOL_SCHEMAS[name],
        ...(def.alwaysLoad ? { _meta: { 'anthropic/alwaysLoad': true } } : {}),
      },
      async (args: unknown, ctx: unknown) =>
        callTool(deps, name, (args ?? {}) as Record<string, unknown>, ctx as RequestCtx),
    )
  }
  server.registerTool(
    '_hook',
    {
      title: 'Officemates hook endpoint',
      description: HOOK_TOOL_DESCRIPTION,
      inputSchema: z.looseObject({}),
    },
    async (args: unknown, ctx: unknown) => {
      const req = (ctx as RequestCtx).mcpReq
      const envelopeInfo = req.envelope?.['io.modelcontextprotocol/clientInfo'] as
        | { name?: unknown }
        | undefined
      const client = typeof envelopeInfo?.name === 'string' ? envelopeInfo.name : deps.clientName()
      // Only Claude Code's own mcp_tool hooks may use this: they arrive without any _meta. A model call (or
      // another host, whose model may run tools without a prompt) could otherwise reset its own gate.
      if (isModelCall(req._meta) || !isClaudeCodeClient(client)) {
        if (!isModelCall(req._meta))
          deps.log.warn('refused a _hook call from a non-Claude Code client', { client })
        return textResult(
          'Refused: _hook is an internal endpoint used by Officemates hooks. Use the other officemates tools instead.',
          true,
        )
      }
      return textResult(await deps.hooks.handle((args ?? {}) as Record<string, unknown>, req.signal))
    },
  )
  return server
}

/**
 * Ties the gate file to what is known about the conversation. An earlier server of the same Claude Code process
 * may have left one: the conversation then still holds the colleague text.
 */
function keepGateFile(o: {
  home: string
  session: DaemonSession
  cache: PeerTurnCache
  log: Logger
}): GateMarker {
  const { home, session, cache, log } = o
  const marker = new GateMarker({
    home,
    claudePid: process.ppid,
    mcpPid: process.pid,
    ping: () => session.ping(),
    onAdopted: (sessionId) => {
      cache.noteSession(sessionId)
      cache.markConversation()
    },
    log,
  })
  cache.onInfluenced = () => marker.activate(cache.sessionId)
  cache.onNewConversation = () => marker.deactivate()
  marker.adopt(cache.sessionId)
  return marker
}

/** `officemates mcp`: the stdio MCP server Claude Code (or Codex) starts for each session. */
export async function runMcpServer(opts: McpServerOptions = {}): Promise<void> {
  const env = opts.env ?? process.env
  const home = opts.home ?? officematesHome(env)
  const log = createLogger('mcp', {
    file: join(homePaths(home).logsDir, 'mcp.log'),
    stderr: env.OFFICEMATES_LOG === 'debug',
  })
  protectStdout()
  process.on('uncaughtException', (e) => log.error('uncaught exception', { error: errorMessage(e) }))
  process.on('unhandledRejection', (e) => log.error('unhandled rejection', { error: errorMessage(e) }))

  const stdin = opts.stdin ?? process.stdin
  const sniffer = new ClientInfoSniffer()
  stdin.pipe(sniffer)
  const transport = new StdioServerTransport(sniffer, opts.stdout ?? process.stdout)

  const session = new DaemonSession({ home, env, log })
  const cache = new PeerTurnCache()
  const marker = keepGateFile({ home, session, cache, log })
  let vendor: Vendor = detectVendor(undefined, env)
  let clientName: string | undefined
  void sniffer.info.then((info) => {
    clientName = info?.name
  })
  const progressMs = Math.max(50, Number(env.OFFICEMATES_PROGRESS_MS) || 15_000)
  const deps: HandlerDeps = {
    session,
    cache,
    log,
    hooks: new HookForwarder({ session, cache, log, env, vendor: () => vendor }),
    clientName: () => clientName,
    progressMs,
  }

  const registered = (async () => {
    const info = await Promise.race([sniffer.info, sleep(2_000).then(() => undefined)])
    vendor = detectVendor(info, env)
    await session.start(registerParams(info, env))
    marker.follow(session.registration?.runtimePid)
  })()

  const handle = serveStdio(
    async () => {
      await Promise.race([registered, sleep(REGISTER_WAIT_MS)])
      const reg = session.registration
      const instructions = buildInstructions(
        reg
          ? { handle: reg.handle, machine: reg.machine, intro: reg.intro }
          : session.hello
            ? { machine: session.hello.machine }
            : {},
      )
      return createOfficematesServer(deps, instructions)
    },
    { transport, onerror: (e) => log.debug('mcp transport error', { error: e.message }) },
  )

  let closing = false
  const shutdown = (reason: string) => {
    if (closing) return
    closing = true
    log.info('shutting down', { reason })
    // The file stays: if Claude Code goes on without this server, the guard hook has to know.
    marker.stop()
    // Claude Code follows SIGINT with SIGTERM after 100 ms and SIGKILL 400 ms later.
    setTimeout(() => process.exit(0), 800).unref()
    void (async () => {
      await session.close()
      await handle.close().catch(() => {})
      process.exit(0)
    })()
  }
  stdin.once('end', () => shutdown('stdin closed'))
  stdin.once('close', () => shutdown('stdin closed'))
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => shutdown(sig))
}
