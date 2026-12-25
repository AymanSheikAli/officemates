import { OfficematesError } from '../shared/errors'
import type { HookParams, HookResult, ListenParams } from '../shared/ipc'
import type { Activity } from '../shared/protocol'
import { officematesToolName, shareableActivity } from './activity'
import { printModeFromEnv } from './ancestry'
import type { DaemonCore } from './core'
import { findWakeId, followUpText } from './format'
import { ToolGate, VOUCHED } from './gate'
import { agentOfHook, toPid } from './hook-agent'
import type { Handoff, IpcConn } from './ipc-server'
import { finishedTask } from './operator-chat'
import { contextOutput, NOOP, preToolUseOutput } from './outputs'
import { type HookInput, normalizeHookPayload } from './payload'
import type { LocalAgent } from './registry'
import { TurnEnd } from './turn-end'
import { isAutoPrompt, TurnTracker } from './turns'

// Claude Code hook handlers. Hot-path events arrive as mcp_tool hooks through the session's own MCP
// server (via 'mcp_tool', agentId known); SessionStart, SessionEnd and the idle listener arrive as
// command hooks (via 'command'). Every handler answers quickly and never throws to the session: on
// trouble the answer is a no-op, except a PreToolUse in a session that holds colleague text, which is
// refused (the gate fails closed).

type Reply = HookResult | Handoff

const ok = (stdout: string = NOOP, turn?: HookResult['turn']): HookResult =>
  turn ? { exitCode: 0, stdout, turn } : { exitCode: 0, stdout }

function isCursor(params: { env: HookParams['env'] }, input?: HookInput): boolean {
  return Boolean(params.env.CURSOR_VERSION || input?.cursorVersion)
}

/** After any other tool the agent has something new to say. */
const WRITING_TOOLS = new Set(['send', 'ask', 'reply'])

/** Hooks of the main thread that follow a UserPromptSubmit with the same prompt id. */
const IN_TURN = new Set([
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'Stop',
  'StopFailure',
])

const CREATE_ON = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'])

/** The tool name of a PreToolUse payload, from either hook shape (used where parsing failed). */
function rawToolName(payload: Record<string, unknown>): string | undefined {
  return typeof payload.tool_name === 'string' && payload.tool_name ? payload.tool_name : undefined
}

export class HookHandlers {
  private readonly gate: ToolGate
  private readonly turnEnd: TurnEnd

  constructor(private readonly core: DaemonCore) {
    this.gate = new ToolGate(core)
    this.turnEnd = new TurnEnd(core, this.gate)
  }

  async hook(params: HookParams, conn: IpcConn): Promise<Reply> {
    try {
      return await this.handle(params, conn)
    } catch (e) {
      // dispatch would turn this into a no-op. For a PreToolUse that may belong to a colleague-steered
      // session (agent lookup, session rebinding and vouching run before the gate's own safety net), the
      // call is refused instead.
      const event =
        params.event === 'hook' || !params.event ? String(params.payload.hook_event_name ?? '') : params.event
      if (event === 'PreToolUse' && this.mayBeGated(params)) {
        const tool = rawToolName(params.payload)
        if (!tool || !officematesToolName(tool)) {
          this.core.log.error('PreToolUse failed before the gate; refusing the call', {
            error: e instanceof Error ? e.message : String(e),
          })
          return ok(
            preToolUseOutput(
              'deny',
              '[Officemates] Could not check this action, and this session holds a message from another agent, so it was not run.',
            ),
          )
        }
      }
      throw e
    }
  }

  /** A failing hook call might belong to a session the gate covers. */
  private mayBeGated(params: HookParams): boolean {
    if (params.peerTurn === true) return true
    try {
      const id = params.agentId ?? params.env.OFFICEMATES_AGENT_ID
      const agent = id ? this.core.registry.get(id) : undefined
      if (!agent) return false
      return this.gate.holdsColleagueText(agent) || agent.turns.influenced
    } catch {
      return true
    }
  }

  private async handle(params: HookParams, conn: IpcConn): Promise<Reply> {
    const input = normalizeHookPayload(params.event, params.payload)
    // Cursor reads Claude Code's settings files too; it gets a silent no-op.
    if (isCursor(params, input)) return { exitCode: 0 }
    const event = params.event === 'hook' || !params.event ? input.event : params.event
    const agent = agentOfHook(this.core, params, input, CREATE_ON.has(event), conn)
    if (!agent) return ok()
    agent.lastHookAt = this.core.now()
    if (input.sessionId && input.sessionId !== agent.sessionId) {
      const changed = this.core.registry.bindSession(agent, input.sessionId)
      if (changed) this.onNewConversation(agent)
      this.core.listeners.rematch()
    }
    // The session's MCP server remembers turns colleagues steered (it outlives a daemon restart).
    const vouched = params.peerTurn === true && input.promptId !== undefined && event !== 'UserPromptSubmit'
    if (vouched) this.vouch(agent, input.promptId)
    if (params.late === true && event === 'Stop') return this.turnEnd.late(agent, input)
    if (IN_TURN.has(event) && !input.subagentId && input.promptId && !agent.turns.knows(input.promptId))
      agent.operatorChat.promptMissed(input.promptId)
    switch (event) {
      case 'SessionStart':
        return this.sessionStart(agent, input)
      case 'SessionEnd':
        return this.sessionEnd(agent, input)
      case 'UserPromptSubmit':
        return this.userPromptSubmit(agent, input, params.peerTurn === true)
      case 'PreToolUse':
        return this.gate.preToolUse(agent, input, conn)
      case 'PermissionRequest':
        return this.gate.permissionRequest(agent, input, conn, params.env)
      case 'PostToolUse':
        return this.postToolUse(agent, input, false)
      case 'PostToolUseFailure':
        return this.postToolUse(agent, input, true)
      case 'PostToolBatch':
        return this.postToolBatch(agent, input)
      case 'Stop':
        // Inside a subagent: the main thread goes on.
        if (input.subagentId) return ok(NOOP, this.gate.turnInfo(agent, input.promptId))
        return this.turnEnd.stop(agent, input)
      case 'StopFailure':
        return this.turnEnd.failure(agent, input)
      case 'SubagentStart':
        return this.subagent(agent, input, true)
      case 'SubagentStop':
        return this.subagent(agent, input, false)
      default:
        return ok()
    }
  }

  // ---------- the conversation ----------

  /** A different session_id on the same runtime: /clear or resume. Old turns no longer apply. */
  private onNewConversation(agent: LocalAgent): void {
    agent.turns.reset()
    // Nobody clears a resident: its old conversation was lost, and its runner hands over the work once more.
    if (agent.mode === 'resident') agent.operatorChat.processRestarted()
    else {
      agent.operatorChat.reset()
      this.core.approvals.cancelAgent(agent.agentId)
    }
    agent.fused = false
    agent.busy = false
    agent.supportsBatch = false
    agent.runningTools.clear()
  }

  /**
   * `claude --resume` under the session id we know: a new process with the old context. What colleagues wrote is
   * still in it, so the gate stays, and so does what the operator waits for.
   */
  private onProcessRestarted(agent: LocalAgent): void {
    agent.operatorChat.processRestarted()
    agent.supportsBatch = false
  }

  /** What the agent still does once this call ended: the newest call still running, if any. */
  private toolFinished(agent: LocalAgent, input: HookInput): Activity | null {
    const tools = agent.runningTools
    const call = input.toolUseId ? tools.get(input.toolUseId)?.call : undefined
    if (call) this.core.approvals.answeredInWindow(agent.agentId, call, input.subagentId)
    if (input.toolUseId) tools.delete(input.toolUseId)
    else tools.clear()
    return [...tools.values()].at(-1)?.activity ?? null
  }

  private vouch(agent: LocalAgent, promptId: string | undefined): void {
    const turn = agent.turns.forPrompt(promptId)
    if (!TurnTracker.gated(turn))
      agent.turns.markInfluenced(turn.promptId, agent.turns.lastInfluencer ?? VOUCHED)
  }

  // ---------- session ----------

  private sessionStart(agent: LocalAgent, input: HookInput): Reply {
    const core = this.core
    // Another session id was dealt with before (see handle).
    if (input.source === 'startup' || input.source === 'resume') this.onProcessRestarted(agent)
    else if (input.source !== undefined && input.source !== 'compact') this.onNewConversation(agent)
    agent.busy = false
    if (input.model && input.model !== agent.model) {
      agent.model = input.model
      void core.upsertAgent(agent)
    }
    if (!agent.online) void core.goOnline(agent)
    agent.runningTools.clear()
    core.setState(agent, 'idle', null)
    const colleagues = core.mirror.onlineColleagues(agent.agentId).length
    const sys = `Officemates: connected as ${core.handleOf(agent)} (${colleagues} ${colleagues === 1 ? 'colleague' : 'colleagues'} online)`
    return ok(contextOutput('SessionStart', core.introText(agent), sys))
  }

  private sessionEnd(agent: LocalAgent, input: HookInput): Reply {
    const core = this.core
    agent.busy = false
    // /clear and /resume end one conversation and start another in the same process, listener included.
    if (input.reason === 'clear' || input.reason === 'resume') return ok()
    core.goOffline(agent, `session ended (${input.reason ?? 'other'})`)
    return ok()
  }

  // ---------- turns ----------

  private userPromptSubmit(agent: LocalAgent, input: HookInput, vouched: boolean): Reply {
    const core = this.core
    const promptId = input.promptId ?? `p-${core.now()}`
    const turn = agent.turns.startTurn(promptId, input.prompt, { resident: this.gate.alwaysGated(agent) })
    if (vouched && !TurnTracker.gated(turn))
      agent.turns.markInfluenced(turn.promptId, agent.turns.lastInfluencer ?? VOUCHED)
    if (turn.origin === 'user') core.resetFuse(agent)
    const wakeId = findWakeId(input.prompt)
    const task = finishedTask(input.prompt)
    core.approvals.threadGoesOn(agent.agentId)
    const about = agent.operatorChat.promptStarted(promptId, {
      wakeId,
      task,
      automatic: isAutoPrompt(input.prompt),
    })
    agent.busy = true
    delete agent.transientNote
    agent.runningTools.clear()
    core.setState(agent, 'working', null)
    // Nothing in this prompt says that its answer goes to the operator, unlike in a wake.
    const notice = task && about ? followUpText(about) : undefined
    const taken = core.takeBatch(agent, 'UserPromptSubmit')
    const first = taken && core.influenceOf(taken.batch)
    if (first) agent.turns.markInfluenced(turn.promptId, first)
    const info = this.gate.turnInfo(agent, turn.promptId)
    const context = [notice, taken?.batch.text].filter(Boolean).join('\n\n')
    if (!context) return ok(NOOP, info)
    const result = ok(contextOutput('UserPromptSubmit', context, taken?.batch.systemMessage), info)
    return taken ? core.handoff(result, taken.delivery) : result
  }

  private postToolUse(agent: LocalAgent, input: HookInput, failed: boolean): Reply {
    const core = this.core
    core.approvals.resolveTerminal(agent.agentId)
    if (!input.subagentId) {
      agent.busy = true
      if (!WRITING_TOOLS.has(officematesToolName(input.toolName ?? '') ?? ''))
        agent.operatorChat.toolUsed(input.promptId)
    }
    core.setWorking(agent, this.toolFinished(agent, input))
    const info = this.gate.turnInfo(agent, input.promptId)
    // PostToolBatch is the better place (once per batch); PostToolUse injects only where it never fires.
    if (failed || agent.supportsBatch) return ok(NOOP, info)
    return this.inject(agent, input, 'PostToolUse')
  }

  private postToolBatch(agent: LocalAgent, input: HookInput): Reply {
    // Every call of the step is over, the refused ones too, for which there is no other hook.
    this.core.approvals.threadGoesOn(agent.agentId, input.subagentId)
    // Inside a subagent: this says nothing about whether the main thread gets PostToolBatch.
    if (input.subagentId) return ok(NOOP, this.gate.turnInfo(agent, input.promptId))
    agent.supportsBatch = true
    agent.busy = true
    return this.inject(agent, input, 'PostToolBatch')
  }

  private inject(agent: LocalAgent, input: HookInput, event: 'PostToolUse' | 'PostToolBatch'): Reply {
    const core = this.core
    // Context returned from a subagent's hook lands in the subagent's transcript only (verified on
    // 2.1.316): the main thread would never see the messages. They stay pending for it.
    if (input.subagentId) return ok(NOOP, this.gate.turnInfo(agent, input.promptId))
    const taken = core.takeBatch(agent, event)
    if (!taken) return ok(NOOP, this.gate.turnInfo(agent, input.promptId))
    const first = core.influenceOf(taken.batch)
    if (first) agent.turns.markInfluenced(input.promptId, first)
    return core.handoff(
      {
        exitCode: 0,
        stdout: contextOutput(event, taken.batch.text, taken.batch.systemMessage),
        turn: this.gate.turnInfo(agent, input.promptId),
      } satisfies HookResult,
      taken.delivery,
    )
  }

  /** Subagents may outlive the turn that started them; they never make the main thread busy. */
  private subagent(agent: LocalAgent, input: HookInput, start: boolean): Reply {
    const core = this.core
    if (!start) {
      if (input.subagentId) core.approvals.threadGoesOn(agent.agentId, input.subagentId)
      core.setWorking(agent, null)
      return ok()
    }
    const turn = agent.turns.forPrompt(input.promptId)
    if (input.subagentId) {
      if (this.gate.alwaysGated(agent))
        agent.turns.markInfluenced(turn.promptId, agent.turns.lastInfluencer ?? VOUCHED)
      agent.turns.noteSubagent(input.subagentId, turn)
    }
    const guarded = this.gate.gateKind(agent, turn, input.subagentId) !== undefined
    const act = shareableActivity(
      { kind: 'think', label: `subagent: ${input.subagentType ?? 'task'}` },
      this.gate.shareLevel(guarded),
      (s) => core.scrubText(s).text,
    )
    core.setWorking(agent, act ?? null)
    return ok()
  }

  // ---------- idle listener (asyncRewake hook) ----------

  /**
   * Parks an idle listener. It never creates an agent: the listener may come before its session's MCP server
   * has registered (a new session, a restarted daemon), and a stand-in agent would take the listener away from
   * the real one, which could then never be woken.
   */
  async listen(params: ListenParams, conn: IpcConn): Promise<Reply> {
    const core = this.core
    if (core.closing) throw new OfficematesError('unavailable', 'the daemon is stopping')
    const envAgent = core.registry.get(params.env.OFFICEMATES_AGENT_ID ?? '')
    // Residents are woken through stdin.
    if (isCursor(params) || envAgent?.mode === 'resident') return { exitCode: 0 }
    const pid = toPid(params.env.CLAUDE_PID)
    // A `claude -p` run stays open while a background hook is pending, so a parked listener would keep an
    // unattended run alive. Claude Code's own variables say it for sure; the command line is a fallback.
    if (printModeFromEnv(params.env) ?? core.isPrintRuntime(pid ?? params.ppid)) return { exitCode: 0 }
    const runtime = pid === undefined ? core.runtimeOf(params.ppid) : { pid, start: core.startOf(pid) }
    return new Promise<Reply>((resolve) => {
      const { sessionId, timeoutMs } = params
      core.listeners.park({ runtime, sessionId, signal: conn.signal, timeoutMs }, resolve)
    })
  }
}
