import { homedir } from 'node:os'
import { installedIn } from '../daemon/installed-packages'
import { classify } from '../daemon/policy/classify'
import { gateDownReason, PURE_READ_TOOLS } from '../hooks/gate-file'
import { errorMessage } from '../shared/errors'
import type { HookEnv, HookParams, HookResult } from '../shared/ipc'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'
import type { Vendor } from '../shared/protocol'
import type { PeerTurnCache } from './gate-cache'
import { carriesPeerMessages, denyTool, hookResultText, normalizeHookInput, peerTurnAsk } from './hook-input'
import type { DaemonSession } from './session'

// Claude Code's hooks on their way to the daemon. They hold up the session while they run, so none waits long
// for a daemon that does not answer: only the two that may wait for a person's decision take longer, and only
// while the daemon still answers pings. Without the daemon a session goes on as if Officemates were not there,
// except one that holds colleague text: it may only read.

/** Every hook that waits for nobody. The daemon answers within milliseconds. */
const QUICK_MS = 5_000
/** A resident's PreToolUse waits for a decision; the answer comes before the hook itself times out (600 s). */
const DECISION_MS = 590_000
/** A question that is open in a window may be answered in the office as long as the daemon keeps it there. */
const WINDOW_MS = LIMITS.WINDOW_APPROVAL_TTL_MS + 30_000
const PING_EVERY_MS = 3_000
/** A daemon that restarts is back within a second or two. */
const RECONNECT_WAIT_MS = 5_000

export interface HookForwarderDeps {
  session: DaemonSession
  cache: PeerTurnCache
  log: Logger
  env: NodeJS.ProcessEnv
  vendor: () => Vendor
}

type Payload = HookParams['payload']

function hookEnv(env: NodeJS.ProcessEnv): HookEnv {
  const out: HookEnv = {}
  const pick = (key: keyof HookEnv, max: number) => {
    const value = env[key]?.slice(0, max)
    if (value) out[key] = value
  }
  pick('OFFICEMATES_AGENT_ID', 40)
  pick('CLAUDE_CODE_SESSION_ID', 100)
  pick('CLAUDE_PROJECT_DIR', 4096)
  pick('CLAUDE_CODE_ENTRYPOINT', 40)
  pick('CLAUDE_CODE_SESSION_ATTENDED', 8)
  pick('CURSOR_VERSION', 40)
  return out
}

function classifyCall(payload: Payload, env: NodeJS.ProcessEnv) {
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : ''
  const input =
    typeof payload.tool_input === 'object' && payload.tool_input !== null
      ? (payload.tool_input as Record<string, unknown>)
      : {}
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd()
  const projectRoot = env.CLAUDE_PROJECT_DIR || cwd
  try {
    return classify(
      { toolName, input },
      { cwd, projectRoot, home: homedir(), installed: installedIn(projectRoot) },
    )
  } catch {
    return { category: 'unknown' as const, risky: true, reasons: ['could not classify the tool call'] }
  }
}

export class HookForwarder {
  /** The end of a turn that the daemon was not there for. Its text may be the answer the operator waits for. */
  private unsentStop: HookParams | undefined

  constructor(private readonly deps: HookForwarderDeps) {
    // Before any newer hook: those wait for the same connection.
    deps.session.onReady = () => void this.sendUnsentStop()
  }

  /** Answers one mcp_tool hook with the JSON Claude Code expects. `signal`: it does not wait any more. */
  async handle(input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const { session, cache, log } = this.deps
    const hook = normalizeHookInput(input)
    if (!hook) return '{}'
    const { event, payload } = hook
    if (typeof payload.session_id === 'string') {
      session.noteSession(payload.session_id)
      cache.noteSession(payload.session_id)
    }
    if (event === 'PreToolUse') cache.noteToolUse(payload.tool_use_id, payload.prompt_id)
    // A turn woken by the idle listener carries the colleague's message in its prompt.
    if (event === 'UserPromptSubmit' && carriesPeerMessages(payload.prompt as string | undefined))
      cache.markPeer(payload.prompt_id)
    try {
      return await this.forward(event, payload, signal)
    } catch (e) {
      log.debug('hook not served', { event, error: errorMessage(e) })
      if (event === 'PreToolUse' && cache.influenced) return this.withoutDaemon(payload, signal)
      if (event === 'Stop') this.keepStop(payload)
      return '{}'
    }
  }

  private params(event: string, payload: Payload): HookParams {
    const { session, cache, env, vendor } = this.deps
    return {
      vendor: vendor(),
      event,
      payload,
      via: 'mcp_tool',
      ...(session.agentId ? { agentId: session.agentId } : {}),
      pid: process.pid,
      ppid: process.ppid,
      env: hookEnv(env),
      // We remember colleague turns across daemon restarts; the daemon gates them even if it forgot.
      ...(cache.isPeer(payload.prompt_id) ? { peerTurn: true } : {}),
    }
  }

  private async forward(event: string, payload: Payload, signal: AbortSignal): Promise<string> {
    const { session, cache } = this.deps
    if (session.state === 'starting') await session.whenReady(3_000)
    else if (session.state !== 'ready') session.poke()
    const params = this.params(event, payload)
    const result = await this.call(params, signal)
    let text = hookResultText(event, result)
    if (event === 'PreToolUse' && params.peerTurn && text.trim() === '{}' && !result?.turn?.peerInfluenced)
      text = this.secondOpinion(payload)
    // The daemon names the turn and whether colleagues influenced it; the message marker in the
    // injected text covers daemons that do not report it.
    if (result?.turn?.peerInfluenced) cache.markPeer(result.turn.promptId)
    if (result?.turn?.colleagueText) cache.markConversation()
    if (carriesPeerMessages(text)) cache.markPeer(payload.prompt_id)
    return text
  }

  private async call(params: HookParams, signal: AbortSignal): Promise<HookResult | undefined> {
    const { session } = this.deps
    const question = params.event === 'PermissionRequest'
    if (!question && params.event !== 'PreToolUse') return session.callQuick('hook', params, QUICK_MS)
    // A ping that gets no answer closes the session's connection, which ends a call on it.
    const hung = new AbortController()
    const ping = async () => {
      if (!(await session.ping())) hung.abort()
    }
    const pings = setInterval(() => void ping(), PING_EVERY_MS)
    try {
      if (!question) return await session.call('hook', params, DECISION_MS)
      // On a connection of its own, so that the daemon hears when Claude Code gives up on the question.
      return await session.callDedicated('hook', params, WINDOW_MS, AbortSignal.any([signal, hung.signal]))
    } finally {
      clearInterval(pings)
    }
  }

  /**
   * A daemon that does not see this turn as a colleague's (an older or restarted daemon) let a call through that
   * we know belongs to one: risky tools still need the user's go-ahead.
   */
  private secondOpinion(payload: Payload): string {
    const verdict = classifyCall(payload, this.deps.env)
    if (!verdict.risky) return '{}'
    this.deps.log.warn('daemon did not gate a colleague turn; asking for a risky tool', {
      tool: payload.tool_name,
    })
    return peerTurnAsk(verdict.reasons)
  }

  /** The daemon did not check a tool call of a session that holds colleague text. */
  private async withoutDaemon(payload: Payload, signal: AbortSignal): Promise<string> {
    if (PURE_READ_TOOLS.has(String(payload.tool_name))) return '{}'
    if (await this.deps.session.whenReady(RECONNECT_WAIT_MS)) {
      try {
        return await this.forward('PreToolUse', payload, signal)
      } catch {}
    }
    this.deps.log.warn('refused a tool call: the daemon could not check it', { tool: payload.tool_name })
    return denyTool(gateDownReason('daemon'))
  }

  private keepStop(payload: Payload): void {
    // A subagent's Stop ends no turn, and without a prompt id nobody can say whose text it is.
    if (payload.agent_id || !payload.prompt_id || !payload.last_assistant_message) return
    this.unsentStop = { ...this.params('Stop', payload), late: true }
  }

  private async sendUnsentStop(): Promise<void> {
    const { session, log } = this.deps
    const stop = this.unsentStop
    if (!stop || !session.agentId) return
    this.unsentStop = undefined
    try {
      await session.callQuick('hook', { ...stop, agentId: session.agentId }, QUICK_MS)
      log.info('told the daemon about a turn that ended while it was away')
    } catch {
      this.unsentStop ??= stop
    }
  }
}
