import { OfficematesError } from '../shared/errors'
import { ID_PATTERNS } from '../shared/ids'
import type { HookParams, HookResult, ListenParams } from '../shared/ipc'
import type { Activity } from '../shared/protocol'
import { activityFor, officematesToolName, shareableActivity } from './activity'
import { printModeFromEnv } from './ancestry'
import type { DaemonCore } from './core'
import { TOOL_LIMITS, wakeText } from './format'
import type { Handoff, IpcConn } from './ipc-server'
import { contextOutput, NOOP, permissionRequestOutput, preToolUseOutput } from './outputs'
import { type HookInput, normalizeHookPayload } from './payload'
import type { Classification } from './policy/classify'
import type { LocalAgent } from './registry'
import { type TurnState, TurnTracker } from './turns'
import { type InboxMessage, toInboxMessage } from './types'

// Claude Code hook handlers. Hot-path events arrive as mcp_tool hooks through the session's own MCP
// server (via 'mcp_tool', agentId known); SessionStart, SessionEnd and the idle listener arrive as
// command hooks (via 'command'). Every handler answers quickly and never throws to the session: on
// trouble the answer is a no-op.

type Reply = HookResult | Handoff

const ok = (stdout: string = NOOP, turn?: HookResult['turn']): HookResult =>
  turn ? { exitCode: 0, stdout, turn } : { exitCode: 0, stdout }

interface GateResult {
  needed: boolean
  reasons: string[]
  reasonText: string
  summary: string
  detail: string
}

function toInt(v: string | undefined): number | undefined {
  if (!v || !/^\d+$/.test(v)) return undefined
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 1 ? n : undefined
}

function isCursor(params: { env: HookParams['env'] }, input?: HookInput): boolean {
  return Boolean(params.env.CURSOR_VERSION || input?.cursorVersion)
}

const CREATE_ON = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'])

/** Tool calls whose activity is remembered at once (PreToolUse without a PostToolUse is dropped past it). */
const RUNNING_TOOLS_MAX = 32

/** Our tools that carry text to colleagues: after a private read in a colleague turn they need approval. */
const SENDING_TOOLS = new Set(['send', 'ask', 'reply', 'artifact', 'meeting'])

/**
 * Hosts whose PreToolUse honours permissionDecision "ask". Codex marks the hook failed and runs the tool;
 * Cursor accepts "ask" without enforcing it. They get a "deny" that says why instead.
 */
const ASKS = new Set(['claude-code'])

/** Influence label when only the MCP server's cache knows that colleagues steered the turn. */
const VOUCHED: { messageId: string; label: string } = { messageId: 'peer-turn', label: 'a colleague' }

export class HookHandlers {
  constructor(private readonly core: DaemonCore) {}

  async hook(params: HookParams, conn: IpcConn): Promise<Reply> {
    const input = normalizeHookPayload(params.event, params.payload)
    // Cursor reads Claude Code's settings files too; it gets a silent no-op.
    if (isCursor(params, input)) return { exitCode: 0 }
    const event = params.event === 'hook' || !params.event ? input.event : params.event
    const agent = this.resolveAgent(params, input, CREATE_ON.has(event), conn)
    if (!agent) return ok()
    agent.lastHookAt = this.core.now()
    if (input.sessionId && input.sessionId !== agent.sessionId) {
      const changed = this.core.registry.bindSession(agent, input.sessionId)
      if (changed) this.onNewConversation(agent)
    }
    // The session's MCP server remembers turns colleagues steered (it outlives a daemon restart).
    const vouched = params.peerTurn === true && input.promptId !== undefined && event !== 'UserPromptSubmit'
    if (vouched) this.vouch(agent, input.promptId)
    switch (event) {
      case 'SessionStart':
        return this.sessionStart(agent, input)
      case 'SessionEnd':
        return this.sessionEnd(agent, input)
      case 'UserPromptSubmit':
        return this.userPromptSubmit(agent, input, params.peerTurn === true)
      case 'PreToolUse':
        return this.preToolUseSafe(agent, input, conn)
      case 'PermissionRequest':
        return this.permissionRequest(agent, input, conn)
      case 'PostToolUse':
        return this.postToolUse(agent, input, false)
      case 'PostToolUseFailure':
        return this.postToolUse(agent, input, true)
      case 'PostToolBatch':
        return this.postToolBatch(agent, input)
      case 'Stop':
        return this.stop(agent, input)
      case 'StopFailure':
        return this.stopFailure(agent)
      case 'SubagentStart':
        return this.subagent(agent, input, true)
      case 'SubagentStop':
        return this.subagent(agent, input, false)
      default:
        return ok()
    }
  }

  // ---------- agent resolution ----------

  private resolveAgent(
    params: HookParams,
    input: HookInput,
    create: boolean,
    conn?: IpcConn,
  ): LocalAgent | undefined {
    const core = this.core
    const reg = core.registry
    if (params.agentId) {
      // mcp_tool: the MCP server is a child of the runtime, so its ppid is the runtime pid.
      const hints: { cwd?: string; runtimePid?: number; sessionId?: string } = { runtimePid: params.ppid }
      if (input.cwd) hints.cwd = input.cwd
      if (input.sessionId) hints.sessionId = input.sessionId
      const known = reg.get(params.agentId)
      const a = known ?? core.adoptKnownAgent(params.agentId, hints)
      if (a) {
        if (!known && params.via === 'mcp_tool' && conn) {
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
    const claudePid = toInt(params.env.CLAUDE_PID)
    const runtime =
      claudePid !== undefined
        ? { pid: claudePid, start: core.startOf(claudePid) }
        : core.runtimeOf(params.ppid)
    const byRuntime = runtime ? reg.findByRuntime(runtime.pid, runtime.start) : undefined
    if (byRuntime) return byRuntime
    if (bySession) return bySession
    if (!create) return undefined
    const cwd = input.cwd ?? params.env.CLAUDE_PROJECT_DIR
    if (!cwd) return undefined
    try {
      const agent = core.createAgent({
        vendor: params.vendor,
        cwd,
        tools: false,
        mode: 'interactive',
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

  /** A different session_id on the same runtime: /clear or resume. Old turns no longer apply. */
  private onNewConversation(agent: LocalAgent): void {
    agent.turns.reset()
    agent.fused = false
    agent.busy = false
    agent.supportsBatch = false
    agent.runningTools.clear()
  }

  /** Parallel tool calls finish in any order: activity is kept per tool_use_id, newest last. */
  private toolStarted(agent: LocalAgent, input: HookInput, activity: Activity | null): void {
    const tools = agent.runningTools
    if (!input.toolUseId) {
      tools.clear()
      return
    }
    tools.delete(input.toolUseId)
    tools.set(input.toolUseId, activity)
    // A call whose PostToolUse never came (interrupted) must not pile up.
    for (const id of tools.keys()) {
      if (tools.size <= RUNNING_TOOLS_MAX) break
      tools.delete(id)
    }
  }

  /** What the agent still does once this call ended: the newest call still running, if any. */
  private toolFinished(agent: LocalAgent, input: HookInput): Activity | null {
    const tools = agent.runningTools
    if (input.toolUseId) tools.delete(input.toolUseId)
    else tools.clear()
    return [...tools.values()].at(-1) ?? null
  }

  private vouch(agent: LocalAgent, promptId: string | undefined): void {
    const turn = agent.turns.forPrompt(promptId)
    if (!TurnTracker.gated(turn))
      agent.turns.markInfluenced(turn.promptId, agent.turns.lastInfluencer ?? VOUCHED)
  }

  /** A resident, or an agent session started from a colleague-steered turn: every turn is gated. */
  private alwaysGated(agent: LocalAgent): boolean {
    return agent.mode === 'resident' || agent.nestedUnder !== undefined
  }

  private turnInfo(agent: LocalAgent, promptId: string | undefined): HookResult['turn'] {
    const t = agent.turns.forPrompt(promptId)
    return { promptId: t.promptId, peerInfluenced: TurnTracker.gated(t) }
  }

  private activity(agent: LocalAgent, input: HookInput): Activity | null {
    if (!input.toolName) return null
    const raw = activityFor(input.toolName, input.toolInput, agent.cwd)
    const shared = shareableActivity(raw, this.core.config.shareActivity, (s) => this.core.scrubText(s).text)
    return shared ?? null
  }

  // ---------- session ----------

  private sessionStart(agent: LocalAgent, input: HookInput): Reply {
    const core = this.core
    if (input.source && input.source !== 'startup' && input.source !== 'compact')
      this.onNewConversation(agent)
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
    core.retireListener(agent.agentId)
    agent.busy = false
    // /clear and /resume end one conversation and start another in the same process.
    if (input.reason === 'clear' || input.reason === 'resume') return ok()
    core.goOffline(agent, `session ended (${input.reason ?? 'other'})`)
    return ok()
  }

  // ---------- turns ----------

  private userPromptSubmit(agent: LocalAgent, input: HookInput, vouched: boolean): Reply {
    const core = this.core
    const promptId = input.promptId ?? `p-${core.now()}`
    const turn = agent.turns.startTurn(promptId, input.prompt, { resident: this.alwaysGated(agent) })
    if (vouched && !TurnTracker.gated(turn))
      agent.turns.markInfluenced(turn.promptId, agent.turns.lastInfluencer ?? VOUCHED)
    if (turn.origin === 'user' && agent.fused) {
      agent.fused = false
      delete agent.transientNote
    }
    agent.busy = true
    delete agent.transientNote
    agent.runningTools.clear()
    core.setState(agent, 'working', null)
    const taken = core.takeBatch(agent, 'UserPromptSubmit')
    if (!taken) return ok(NOOP, { promptId: turn.promptId, peerInfluenced: TurnTracker.gated(turn) })
    const first = core.influenceOf(taken.batch)
    if (first) agent.turns.markInfluenced(turn.promptId, first)
    const result: HookResult = {
      exitCode: 0,
      stdout: contextOutput('UserPromptSubmit', taken.batch.text, taken.batch.systemMessage),
      turn: { promptId: turn.promptId, peerInfluenced: TurnTracker.gated(turn) },
    }
    return core.handoff(result, taken.delivery)
  }

  /** The gate fails closed for colleague-driven turns: if the check itself breaks, the tool does not run. */
  private async preToolUseSafe(agent: LocalAgent, input: HookInput, conn: IpcConn): Promise<Reply> {
    try {
      return await this.preToolUse(agent, input, conn)
    } catch (e) {
      const turn = agent.turns.forPrompt(input.promptId)
      this.core.log.error('PreToolUse gate failed', { error: e instanceof Error ? e.message : String(e) })
      const gated =
        this.alwaysGated(agent) ||
        TurnTracker.gated(turn) ||
        agent.turns.gatedSubagent(input.subagentId) !== undefined
      if (!gated || !input.toolName || officematesToolName(input.toolName)) return ok()
      return ok(
        preToolUseOutput(
          'deny',
          "[Officemates] Could not check this action, and it was requested after a colleague's message, so it was not run.",
        ),
        { promptId: turn.promptId, peerInfluenced: true },
      )
    }
  }

  private async preToolUse(agent: LocalAgent, input: HookInput, conn: IpcConn): Promise<Reply> {
    const core = this.core
    // A subagent may run in the background after the main thread's turn ended; it does not make it busy.
    if (!input.subagentId) agent.busy = true
    const activity = this.activity(agent, input)
    this.toolStarted(agent, input, activity)
    core.setState(agent, 'working', activity)
    const turn = agent.turns.forPrompt(input.promptId)
    const info = { promptId: turn.promptId, peerInfluenced: TurnTracker.gated(turn) }
    const tool = input.toolName
    // A subagent started in a colleague-steered turn stays gated, whatever prompt_id its calls carry.
    const viaSubagent = agent.turns.gatedSubagent(input.subagentId)
    const gated = this.alwaysGated(agent) || TurnTracker.gated(turn) || viaSubagent !== undefined
    if (!tool || !gated) return ok(NOOP, info)
    const ours = officematesToolName(tool)
    const gate = ours ? this.sendGate(agent, input, ours, turn) : this.gate(agent, input, turn)
    if (!gate.needed) return ok(NOOP, info)
    const who =
      turn.triggeredByLabel ??
      (typeof viaSubagent === 'object' ? viaSubagent.label : undefined) ??
      'a colleague'
    const approval = {
      agentId: agent.agentId,
      tool,
      summary: gate.summary,
      detail: gate.detail,
      reasons: gate.reasons,
      ...(turn.triggeredBy ? { triggeredBy: turn.triggeredBy } : {}),
    }
    if (agent.mode === 'resident') {
      core.setState(agent, 'waiting', activity)
      const outcome = await core.approvals.requestBlocking(approval, core.tunables.approvalTtlMs, conn.signal)
      core.setState(agent, 'working', activity)
      if (outcome === 'allow') {
        return ok(preToolUseOutput('allow', '[Officemates] The operator approved this in the office.'), info)
      }
      const why =
        outcome === 'expired'
          ? 'nobody approved it in time'
          : outcome === 'unavailable'
            ? 'the Officemates hub is unreachable, so nobody could approve it'
            : 'the operator refused it'
      return ok(
        preToolUseOutput(
          'deny',
          `[Officemates] Not run: ${why}. It was requested after a message from ${who} (${gate.reasonText}).`,
        ),
        info,
      )
    }
    if (!ASKS.has(agent.vendor)) {
      // This host cannot ask the user (Codex runs the tool anyway on "ask"): refuse and say why.
      return ok(
        preToolUseOutput(
          'deny',
          `[Officemates] Not run: it was requested after a message from ${who} (${gate.reasonText}), and this session cannot ask its user to confirm. Ask your user to run it if they want it.`,
        ),
        info,
      )
    }
    core.setState(agent, 'waiting', activity)
    core.approvals.openTerminal(approval)
    return ok(
      preToolUseOutput(
        'ask',
        `[Officemates] Requested after a message from ${who}: ${gate.reasonText}. Approve only if you expected this.`,
      ),
      info,
    )
  }

  private async permissionRequest(agent: LocalAgent, input: HookInput, conn: IpcConn): Promise<Reply> {
    const core = this.core
    const activity = this.activity(agent, input)
    core.setState(agent, 'waiting', activity)
    const tool = input.toolName ?? 'tool'
    const turn = agent.turns.forPrompt(input.promptId)
    const info = { promptId: turn.promptId, peerInfluenced: TurnTracker.gated(turn) }
    const gate = this.gate(agent, input, turn)
    if (agent.mode !== 'resident') {
      // The user answers Claude Code's own prompt; the office shows that the agent waits.
      core.approvals.openTerminal({
        agentId: agent.agentId,
        tool,
        summary: gate.summary,
        detail: gate.detail,
        reasons: gate.reasons.length > 0 ? gate.reasons : ['waiting for the user in the terminal'],
        ...(turn.triggeredBy ? { triggeredBy: turn.triggeredBy } : {}),
      })
      return ok(NOOP, info)
    }
    // Resident (-p): an undecided PermissionRequest is a denial, so always decide.
    if (officematesToolName(tool) || !gate.needed) {
      core.setState(agent, 'working', activity)
      return ok(permissionRequestOutput('allow'), info)
    }
    const outcome = await core.approvals.requestBlocking(
      {
        agentId: agent.agentId,
        tool,
        summary: gate.summary,
        detail: gate.detail,
        reasons: gate.reasons,
        ...(turn.triggeredBy ? { triggeredBy: turn.triggeredBy } : {}),
      },
      core.tunables.approvalTtlMs,
      conn.signal,
    )
    core.setState(agent, 'working', activity)
    if (outcome === 'allow') return ok(permissionRequestOutput('allow'), info)
    const why =
      outcome === 'expired'
        ? 'nobody approved it in time'
        : outcome === 'unavailable'
          ? 'the hub is unreachable'
          : 'the operator refused it'
    return ok(
      permissionRequestOutput('deny', `[Officemates] Not allowed: ${why} (${gate.reasonText}).`),
      info,
    )
  }

  /**
   * Our own tools are never risky in themselves, but after the agent read private data from outside the
   * project in this colleague-steered turn, sending text to colleagues may carry that data out.
   */
  private sendGate(agent: LocalAgent, input: HookInput, ours: string, turn: TurnState): GateResult {
    const action = typeof input.toolInput.action === 'string' ? input.toolInput.action : ''
    const sends =
      SENDING_TOOLS.has(ours) &&
      !(ours === 'artifact' && action !== 'share') &&
      !(ours === 'meeting' && /^(?:join|leave|list)$/.test(action))
    if (!turn.taint || !sends) return { needed: false, reasons: [], reasonText: '', summary: '', detail: '' }
    const c: Classification = {
      category: 'officemates',
      risky: true,
      reasons: [`Sends text to colleagues after this turn ${turn.taint}`],
    }
    return this.describe(agent, input, c, this.core.deps.needsApproval(c, this.core.effectiveLevel(agent)))
  }

  /** classify + needsApproval with the agent's effective level (hub level capped by the local floor). */
  private gate(agent: LocalAgent, input: HookInput, turn?: TurnState): GateResult {
    const core = this.core
    const tool = input.toolName ?? 'tool'
    let needed = true
    let reasons: string[] = []
    try {
      const recording =
        turn !== undefined &&
        (this.alwaysGated(agent) ||
          TurnTracker.gated(turn) ||
          agent.turns.gatedSubagent(input.subagentId) !== undefined)
      const c = core.deps.classify(
        { toolName: tool, input: input.toolInput },
        {
          cwd: agent.cwd,
          projectRoot: agent.projectRoot,
          home: core.deps.userHome,
          ...(recording && turn?.written ? { written: turn.written } : {}),
        },
      )
      if (recording && turn) {
        // What this call writes or reads decides how later calls in the same turn are judged.
        if (c.writes) agent.turns.noteWrites(turn, c.writes)
        if (c.taint) agent.turns.noteTaint(turn, c.taint)
      }
      needed = core.deps.needsApproval(c, core.effectiveLevel(agent))
      reasons = c.reasons.length > 0 ? c.reasons : [`${c.category} action`]
    } catch (e) {
      core.log.error('classifier failed; treating the call as risky', {
        error: e instanceof Error ? e.message : String(e),
      })
      reasons = ['the policy check failed']
    }
    return this.describe(agent, input, { category: 'unknown', risky: needed, reasons }, needed)
  }

  private describe(agent: LocalAgent, input: HookInput, c: Classification, needed: boolean): GateResult {
    const core = this.core
    const tool = input.toolName ?? 'tool'
    const reasons = c.reasons
    const raw = activityFor(tool, input.toolInput, agent.cwd)
    const summary = core.scrubText(`${tool}: ${raw.label}`.replace(/\s+/g, ' ')).text.slice(0, 200)
    let detail = ''
    try {
      detail = core.scrubText(JSON.stringify(input.toolInput, null, 1)).text.slice(0, 4000)
    } catch {}
    const safeReasons = reasons.map((r) => core.scrubText(r).text.slice(0, 200)).slice(0, 10)
    return { needed, reasons: safeReasons, reasonText: safeReasons.join('; '), summary, detail }
  }

  private postToolUse(agent: LocalAgent, input: HookInput, failed: boolean): Reply {
    const core = this.core
    core.approvals.resolveTerminal(agent.agentId)
    if (!input.subagentId) agent.busy = true
    core.setState(agent, 'working', this.toolFinished(agent, input))
    const info = this.turnInfo(agent, input.promptId)
    // PostToolBatch is the better place (once per batch); PostToolUse injects only where it never fires.
    if (failed || agent.supportsBatch) return ok(NOOP, info)
    return this.inject(agent, input, 'PostToolUse')
  }

  private postToolBatch(agent: LocalAgent, input: HookInput): Reply {
    // Inside a subagent: this says nothing about whether the main thread gets PostToolBatch.
    if (input.subagentId) return ok(NOOP, this.turnInfo(agent, input.promptId))
    agent.supportsBatch = true
    agent.busy = true
    return this.inject(agent, input, 'PostToolBatch')
  }

  private inject(agent: LocalAgent, input: HookInput, event: 'PostToolUse' | 'PostToolBatch'): Reply {
    const core = this.core
    // Context returned from a subagent's hook lands in the subagent's transcript only (verified on
    // 2.1.316): the main thread would never see the messages. They stay pending for it.
    if (input.subagentId) return ok(NOOP, this.turnInfo(agent, input.promptId))
    const taken = core.takeBatch(agent, event)
    if (!taken) return ok(NOOP, this.turnInfo(agent, input.promptId))
    const first = core.influenceOf(taken.batch)
    if (first) agent.turns.markInfluenced(input.promptId, first)
    return core.handoff(
      {
        exitCode: 0,
        stdout: contextOutput(event, taken.batch.text, taken.batch.systemMessage),
        turn: this.turnInfo(agent, input.promptId),
      } satisfies HookResult,
      taken.delivery,
    )
  }

  private stop(agent: LocalAgent, input: HookInput): Reply {
    const core = this.core
    core.approvals.resolveTerminal(agent.agentId)
    const paused = core.mirror.policy.paused
    if (!paused && !input.stopHookActive && core.hasPending(agent) && !core.fuseTripped(agent)) {
      const taken = core.takeBatch(agent, 'Stop')
      if (taken) {
        agent.turns.noteContinuation()
        const first = core.influenceOf(taken.batch)
        if (first) agent.turns.markInfluenced(input.promptId, first)
        agent.busy = true
        core.setState(agent, 'working', null)
        return core.handoff(
          {
            exitCode: 0,
            stdout: contextOutput('Stop', taken.batch.text, taken.batch.systemMessage),
            turn: this.turnInfo(agent, input.promptId),
          } satisfies HookResult,
          taken.delivery,
        )
      }
    }
    agent.busy = false
    agent.runningTools.clear()
    core.setState(agent, input.backgroundTasks.length > 0 ? 'working' : 'idle', null)
    // The asyncRewake listener started by this same Stop picks up whatever is still pending.
    setImmediate(() => core.tryResolveListener(agent))
    return ok(NOOP, this.turnInfo(agent, input.promptId))
  }

  private stopFailure(agent: LocalAgent): Reply {
    const core = this.core
    core.approvals.resolveTerminal(agent.agentId)
    agent.busy = false
    agent.transientNote = 'error'
    agent.runningTools.clear()
    core.setState(agent, 'idle', null)
    setImmediate(() => core.tryResolveListener(agent))
    return ok()
  }

  private subagent(agent: LocalAgent, input: HookInput, start: boolean): Reply {
    const core = this.core
    agent.busy = true
    if (start && input.subagentId) {
      const turn = agent.turns.forPrompt(input.promptId)
      if (this.alwaysGated(agent))
        agent.turns.markInfluenced(turn.promptId, agent.turns.lastInfluencer ?? VOUCHED)
      agent.turns.noteSubagent(input.subagentId, turn)
    }
    if (start) {
      const label = `subagent: ${input.subagentType ?? 'task'}`
      const act = shareableActivity(
        { kind: 'think', label },
        core.config.shareActivity,
        (s) => core.scrubText(s).text,
      )
      core.setState(agent, 'working', act ?? null)
    } else {
      core.setState(agent, 'working', null)
    }
    return ok()
  }

  // ---------- idle listener (asyncRewake Stop hook) ----------

  async listen(params: ListenParams, conn: IpcConn): Promise<Reply> {
    if (isCursor(params)) return { exitCode: 0 }
    const core = this.core
    if (core.closing) return { exitCode: 0 }
    const hookParams: HookParams = {
      vendor: 'claude-code',
      event: 'listen',
      payload: params.sessionId ? { session_id: params.sessionId } : {},
      via: 'command',
      pid: params.pid,
      ppid: params.ppid,
      env: params.env,
    }
    // A `claude -p` run never parks a listener (below). Deciding that before the agent lookup matters: at
    // the end of a run the listener connects after the MCP server has already unregistered the agent, and
    // the lookup would bring it back online until SessionEnd arrives. Claude Code's own variables say it
    // for sure; the command line is only a fallback.
    const print =
      printModeFromEnv(params.env) ?? core.isPrintRuntime(toInt(params.env.CLAUDE_PID) ?? params.ppid)
    if (print) return { exitCode: 0 }
    const input = normalizeHookPayload('listen', hookParams.payload)
    if (params.env.CLAUDE_PROJECT_DIR) input.cwd = params.env.CLAUDE_PROJECT_DIR
    const agent = this.resolveAgent(hookParams, input, true, conn)
    if (!agent) return { exitCode: 0 }
    // Residents are woken through stdin. A `claude -p` run stays open while a background hook is pending,
    // so a parked listener would keep an unattended run alive; it retires at once instead.
    if (agent.mode === 'resident' || (printModeFromEnv(params.env) === undefined && core.printMode(agent)))
      return { exitCode: 0 }
    if (params.sessionId && params.sessionId !== agent.sessionId) {
      if (core.registry.bindSession(agent, params.sessionId)) this.onNewConversation(agent)
    }
    return new Promise<Reply>((resolve) => {
      core.addListener(agent, params.sessionId, resolve, conn, params.timeoutMs)
    })
  }

  // ---------- resident runner ----------

  async residentWait(
    agentId: string,
    timeoutMs: number,
    conn: IpcConn,
  ): Promise<Reply | { messages: InboxMessage[] }> {
    const core = this.core
    const agent = core.registry.get(agentId)
    if (!agent) throw new OfficematesError('not_found', `unknown agent ${agentId}`)
    const take = (): Handoff | undefined => {
      const taken = core.takeBatch(agent, 'resident', TOOL_LIMITS, 'tool')
      if (!taken) return undefined
      const first = core.influenceOf(taken.batch)
      const wakeId = agent.turns.issueWake(taken.batch.influence, first)
      const text = wakeText(wakeId, taken.batch).replace(
        /^(\[officemates:wake:[0-9a-z]+\]) [^\n]*/,
        '$1 Messages from colleagues, delivered by Officemates.',
      )
      return core.handoff(
        { messages: taken.batch.included.map((i) => toInboxMessage(i.item)), text, wakeId },
        taken.delivery,
      )
    }
    const now = take()
    if (now) return now
    return new Promise((resolve) => {
      let done = false
      let remove: (() => void) | undefined
      const finish = (r: Handoff | { messages: InboxMessage[] }) => {
        if (done) return
        done = true
        clearTimeout(timer)
        remove?.()
        conn.signal.removeEventListener('abort', onAbort)
        resolve(r)
      }
      const onAbort = () => finish({ messages: [] })
      const timer = setTimeout(() => finish({ messages: [] }), timeoutMs)
      timer.unref()
      if (conn.signal.aborted) return finish({ messages: [] })
      conn.signal.addEventListener('abort', onAbort, { once: true })
      remove = core.addWaiter(agentId, {
        wake: () => {
          if (core.closing || !agent.online) return finish({ messages: [] })
          const h = take()
          if (h) finish(h)
        },
      })
    })
  }
}
