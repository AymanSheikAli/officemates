import { errorMessage } from '../shared/errors'
import type { HookEnv, HookResult } from '../shared/ipc'
import { isOperatorName, OPERATOR_LABEL } from '../shared/operator-name'
import type { Activity, Level } from '../shared/protocol'
import { activityFor, callSummary, officematesToolName, oneLine, shareableActivity } from './activity'
import { printModeFromEnv } from './ancestry'
import { type ApprovalInput, callKey } from './approvals'
import type { DaemonCore } from './core'
import { installedIn } from './installed-packages'
import type { IpcConn } from './ipc-server'
import { isOfficeChat } from './operator-chat'
import { NOOP, permissionRequestOutput, preToolUseOutput } from './outputs'
import { askReachesPerson, describePermissionMode, type HookInput } from './payload'
import type { Classification } from './policy/classify'
import type { LocalAgent } from './registry'
import { type GateKind, type TurnState, TurnTracker } from './turns'

// The policy gate: what a session that holds colleague text may do without a person's go-ahead. It answers
// Claude Code's PreToolUse and PermissionRequest hooks, and says whether text may leave the machine.

type Reply = HookResult

const ok = (stdout: string = NOOP, turn?: HookResult['turn']): HookResult =>
  turn ? { exitCode: 0, stdout, turn } : { exitCode: 0, stdout }

interface GateResult {
  needed: boolean
  reasons: string[]
  reasonText: string
  summary: string
  detail: string
}

/**
 * Our tools that carry text out of the machine: after a private read in a gated turn they need approval.
 * The status note counts too: every machine on the hub sees it.
 */
const SENDING_TOOLS = new Set(['send', 'ask', 'reply', 'artifact', 'meeting', 'status'])

/**
 * Hosts whose PreToolUse honours permissionDecision "ask". Codex marks the hook failed and runs the tool;
 * Cursor accepts "ask" without enforcing it. They get a "deny" that says why instead.
 */
const ASKS = new Set(['claude-code'])

/** What Claude Code asks with a form of its own (a choice of answers, a plan): yes or no does not answer it. */
const ANSWERED_WITH_A_FORM = new Set(['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode'])

/** Influence label when only the MCP server's cache knows that colleagues steered the turn. */
export const VOUCHED: { messageId: string; label: string } = {
  messageId: 'peer-turn',
  label: 'another agent',
}

/** A call of a tool of our MCP server (either install form), with the name the server receives. */
const OUR_TOOL_CALL = /^mcp__(?:plugin_officemates_)?officemates__([A-Za-z0-9_]{1,64})$/

/** Fetch tools whose results can carry private data when they read a local service. */
const FETCH_TOOLS = new Set(['webfetch', 'web_fetch', 'fetch'])
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0|[a-z0-9-]+\.localhost)$/i

function localFetchHost(toolName: string, input: Record<string, unknown>): string | undefined {
  if (!FETCH_TOOLS.has(toolName.toLowerCase())) return undefined
  const url = typeof input.url === 'string' ? input.url : undefined
  if (!url) return undefined
  try {
    const host = new URL(url).hostname.toLowerCase()
    return LOCAL_HOST.test(host) ? host : undefined
  } catch {
    return undefined
  }
}

/** Tool calls whose activity is remembered at once (PreToolUse without a PostToolUse is dropped past it). */
const RUNNING_TOOLS_MAX = 32

/** The tool input for an approval. Left out when the hook did not carry all of it. */
const exactly = (input: HookInput): Pick<ApprovalInput, 'toolInput'> =>
  input.inputMissing ? {} : { toolInput: input.toolInput }

/** The message that led to this turn, for an approval. */
const cause = (turn: TurnState): Pick<ApprovalInput, 'triggeredBy' | 'triggeredByLabel'> => ({
  ...(turn.triggeredBy ? { triggeredBy: turn.triggeredBy } : {}),
  ...(turn.triggeredByLabel ? { triggeredByLabel: turn.triggeredByLabel } : {}),
})

/** The message behind a call, in words that the model and the person at the window both read. */
function messageFrom(label = 'another agent'): string {
  return label === OPERATOR_LABEL ? 'a message written in the office' : `a message from ${label}`
}

/** Text that leaves the machine after a private read. */
const leaves = (reason: string): Classification => ({
  category: 'officemates',
  risky: true,
  reasons: [reason],
})

export class ToolGate {
  constructor(private readonly core: DaemonCore) {}

  /** A resident, or an agent session started from a colleague-steered turn: every turn is gated. */
  alwaysGated(agent: LocalAgent): boolean {
    return agent.mode === 'resident' || agent.nestedUnder !== undefined
  }

  /** The session holds colleague text, or acts for colleagues: without this gate it must not go on working. */
  holdsColleagueText(agent: LocalAgent): boolean {
    return this.alwaysGated(agent) || agent.turns.conversationInfluenced
  }

  /** What the session's MCP server has to know about the turn, in case it loses the daemon. */
  turnInfo(agent: LocalAgent, promptId: string | undefined): NonNullable<HookResult['turn']> {
    const turn = agent.turns.forPrompt(promptId)
    return {
      promptId: turn.promptId,
      peerInfluenced: TurnTracker.gated(turn),
      ...(this.holdsColleagueText(agent) ? { colleagueText: true } : {}),
    }
  }

  /**
   * What the office may see of a tool call. In a session that holds colleague text, only the kind goes out:
   * a colleague could otherwise ask for data to be smuggled out in Grep patterns, paths or commands, which
   * every machine on the hub sees.
   */
  activity(agent: LocalAgent, input: HookInput, guarded: boolean): Activity | null {
    if (!input.toolName) return null
    const raw = activityFor(input.toolName, input.toolInput, input.cwd ?? agent.cwd)
    const shared = shareableActivity(raw, this.shareLevel(guarded), (s) => this.core.scrubText(s).text)
    return shared ?? null
  }

  shareLevel(guarded: boolean): 'full' | 'kind-only' | 'off' {
    const level = this.core.config.shareActivity
    return guarded && level === 'full' ? 'kind-only' : level
  }

  /** The gate that covers a call: peer (agent level), conversation (risky only) or none. */
  gateKind(agent: LocalAgent, turn: TurnState, subagentId: string | undefined): GateKind | undefined {
    if (this.alwaysGated(agent) || agent.turns.gatedSubagent(subagentId) !== undefined) return 'peer'
    return agent.turns.gateOf(turn)
  }

  /** Level for a turn: a colleague-steered turn uses the agent's level; the user's own turns use collaborate. */
  private levelFor(agent: LocalAgent, kind: GateKind): Level {
    const level = this.core.effectiveLevel(agent)
    if (kind === 'peer') return level
    return level === 'observe' ? 'collaborate' : level
  }

  /** Parallel tool calls finish in any order: activity is kept per tool_use_id, newest last. */
  private toolStarted(agent: LocalAgent, input: HookInput, activity: Activity | null): void {
    const tools = agent.runningTools
    if (!input.toolUseId) {
      tools.clear()
      return
    }
    const call =
      input.toolName && this.core.approvals.officeAnswers
        ? callKey({ agentId: agent.agentId, tool: input.toolName, ...exactly(input) })
        : undefined
    tools.delete(input.toolUseId)
    tools.set(input.toolUseId, call ? { activity, call } : { activity })
    // A call whose PostToolUse never came (interrupted) must not pile up.
    for (const id of tools.keys()) {
      if (tools.size <= RUNNING_TOOLS_MAX) break
      tools.delete(id)
    }
  }

  /** The gate fails closed for colleague-driven turns: if the check itself breaks, the tool does not run. */
  async preToolUse(agent: LocalAgent, input: HookInput, conn: IpcConn): Promise<Reply> {
    try {
      return await this.decide(agent, input, conn)
    } catch (e) {
      const turn = agent.turns.forPrompt(input.promptId)
      this.core.log.error('PreToolUse gate failed', { error: e instanceof Error ? e.message : String(e) })
      const gated = this.gateKind(agent, turn, input.subagentId) !== undefined
      if (!gated || !input.toolName || officematesToolName(input.toolName)) return ok()
      return ok(
        preToolUseOutput(
          'deny',
          '[Officemates] Could not check this action, and this session holds a message from another agent, so it was not run.',
        ),
        this.turnInfo(agent, turn.promptId),
      )
    }
  }

  private async decide(agent: LocalAgent, input: HookInput, conn: IpcConn): Promise<Reply> {
    const core = this.core
    // A subagent may run in the background after the main thread's turn ended; it does not make it busy.
    if (!input.subagentId) agent.busy = true
    const turn = agent.turns.forPrompt(input.promptId)
    // A subagent started in a colleague-steered turn stays gated, whatever prompt_id its calls carry.
    const viaSubagent = agent.turns.gatedSubagent(input.subagentId)
    const kind = this.gateKind(agent, turn, input.subagentId)
    const activity = this.activity(agent, input, kind !== undefined)
    this.toolStarted(agent, input, activity)
    core.setWorking(agent, activity)
    const info = this.turnInfo(agent, turn.promptId)
    if (!input.subagentId) agent.operatorChat.toolUsed(input.promptId)
    const tool = input.toolName
    const ours = tool ? officematesToolName(tool) : undefined
    // The call our MCP server is about to serve passed this hook, so its result may carry colleague text.
    const ourCall = tool ? OUR_TOOL_CALL.exec(tool)?.[1] : undefined
    const pass = (out: string = NOOP) => {
      if (ourCall) agent.turns.admitTool(ourCall, input.subagentId !== undefined)
      return ok(out, info)
    }
    if (!kind) this.noteSecretRead(agent, input, turn)
    if (!tool || !kind) return pass()
    const level = this.levelFor(agent, kind)
    const gate = ours
      ? this.sendGate(agent, input, ours, turn, level)
      : this.gate(agent, input, turn, level, true)
    if (!gate.needed) return pass()
    const from =
      (kind === 'peer' ? turn.triggeredByLabel : undefined) ??
      (typeof viaSubagent === 'object' ? viaSubagent.label : undefined) ??
      agent.turns.lastInfluencer?.label
    const message = messageFrom(from)
    const origin =
      kind === 'peer'
        ? `it was requested after ${message}`
        : `this conversation holds ${message}, which may have led to it`
    if (agent.mode === 'resident') {
      core.setState(agent, 'waiting', activity)
      const triggeredBy = turn.triggeredBy ?? agent.turns.lastInfluencer?.messageId
      const outcome = await core.approvals.requestBlocking(
        {
          agentId: agent.agentId,
          tool,
          summary: gate.summary,
          detail: gate.detail,
          reasons: gate.reasons,
          ...(triggeredBy ? { triggeredBy } : {}),
          ...(from ? { triggeredByLabel: from } : {}),
          ...exactly(input),
          event: 'PreToolUse',
        },
        core.tunables.approvalTtlMs,
        conn.signal,
      )
      core.setWorking(agent, activity)
      if (outcome === 'allow')
        return pass(preToolUseOutput('allow', '[Officemates] The operator approved this.'))
      const why =
        outcome === 'expired'
          ? 'nobody approved it in time'
          : outcome === 'unavailable'
            ? 'the Officemates hub is unreachable, so nobody could approve it'
            : 'the operator refused it'
      return ok(
        preToolUseOutput(
          'deny',
          `[Officemates] Not run: ${why}. It was requested after ${message} (${gate.reasonText}).`,
        ),
        info,
      )
    }
    if (!ASKS.has(agent.vendor)) {
      // This host cannot ask the user (Codex runs the tool anyway on "ask"): refuse and say why.
      return ok(
        preToolUseOutput(
          'deny',
          `[Officemates] Not run: ${origin} (${gate.reasonText}), and this session cannot ask its user to confirm. Ask your user to run it if they want it.`,
        ),
        info,
      )
    }
    if (!askReachesPerson(input.permissionMode)) {
      // In bypass mode Claude Code drops an ask for writes to its own sensitive paths and runs them; dontAsk
      // never asks; an unknown mode might do either. Refuse and tell the model what its user can do.
      core.log.warn('refused a gated call: this session cannot be trusted to ask', {
        agentId: agent.agentId,
        tool,
        permissionMode: input.permissionMode ?? null,
      })
      return ok(
        preToolUseOutput(
          'deny',
          `[Officemates] Not run: ${origin} (${gate.reasonText}), and ${describePermissionMode(input.permissionMode)}, so nobody could confirm it. Ask your user to run it themselves, or to turn permission prompts back on (Shift+Tab in the terminal, the mode menu in VS Code, or start Claude Code with --permission-mode default) and ask again.`,
        ),
        info,
      )
    }
    // Claude Code asks with a PermissionRequest next, which puts the question in the office.
    core.setState(agent, 'waiting', activity)
    const prompt =
      kind === 'peer'
        ? `[Officemates] Requested after ${message}: ${gate.reasonText}. Approve only if you expected this.`
        : `[Officemates] This conversation holds ${message}, which may have led to this request: ${gate.reasonText}. Approve only if you expected this.`
    return pass(preToolUseOutput('ask', prompt))
  }

  /** Somebody can see the question of this session: Claude Code runs in a terminal or an editor. */
  private hasWindow(agent: LocalAgent, env: HookEnv): boolean {
    return ASKS.has(agent.vendor) && !(printModeFromEnv(env) ?? this.core.printMode(agent))
  }

  async permissionRequest(agent: LocalAgent, input: HookInput, conn: IpcConn, env: HookEnv): Promise<Reply> {
    const core = this.core
    const tool = input.toolName ?? 'tool'
    const turn = agent.turns.forPrompt(input.promptId)
    const kind = this.gateKind(agent, turn, input.subagentId)
    const activity = this.activity(agent, input, kind !== undefined)
    core.setState(agent, 'waiting', activity)
    const info = this.turnInfo(agent, turn.promptId)
    // Without colleague text only the risks are worth a word: Claude Code asks for reasons of its own.
    const gate = this.gate(agent, input, turn, kind ? this.levelFor(agent, kind) : 'collaborate', false)
    if (agent.mode !== 'resident') {
      // What the user started themselves is shown as far as shareActivity goes, whatever the conversation holds.
      // What a message started is always shown.
      if (kind !== 'peer' && core.config.shareActivity !== 'full') return ok(NOOP, info)
      const question = {
        agentId: agent.agentId,
        tool,
        summary: gate.summary,
        detail: gate.detail,
        reasons: gate.needed ? gate.reasons : [],
        ...cause(turn),
        ...exactly(input),
      }
      if (!this.hasWindow(agent, env) || ANSWERED_WITH_A_FORM.has(tool)) {
        core.approvals.openTerminal(question)
        return ok(NOOP, info)
      }
      const answer = await core.approvals.requestInWindow(question, conn.signal, input.subagentId)
      if (!answer) return ok(NOOP, info)
      core.setWorking(agent, activity)
      return ok(
        answer === 'allow'
          ? permissionRequestOutput('allow')
          : permissionRequestOutput('deny', '[Officemates] Not allowed: your user refused it in the office.'),
        info,
      )
    }
    // Resident (-p): an undecided PermissionRequest is a denial, so always decide.
    if (officematesToolName(tool) || !gate.needed) {
      core.setWorking(agent, activity)
      return ok(permissionRequestOutput('allow'), info)
    }
    const outcome = await core.approvals.requestBlocking(
      {
        agentId: agent.agentId,
        tool,
        summary: gate.summary,
        detail: gate.detail,
        reasons: gate.reasons,
        ...cause(turn),
        // An allow this exact call got at PreToolUse answers this follow-up without a second approval.
        ...exactly(input),
        event: 'PermissionRequest',
      },
      core.tunables.approvalTtlMs,
      conn.signal,
    )
    core.setWorking(agent, activity)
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
   * Our own tools are never risky in themselves, but after the agent read private data in this conversation,
   * sending text to colleagues (or setting a status note every machine sees) may carry that data out.
   */
  private sendGate(
    agent: LocalAgent,
    input: HookInput,
    ours: string,
    turn: TurnState,
    level: Level,
  ): GateResult {
    const action = typeof input.toolInput.action === 'string' ? input.toolInput.action : ''
    const sends =
      SENDING_TOOLS.has(ours) &&
      !(ours === 'artifact' && action !== 'share') &&
      !(ours === 'meeting' && /^(?:join|leave|list)$/.test(action)) &&
      !(ours === 'status' && !(typeof input.toolInput.text === 'string' && input.toolInput.text.trim()))
    const taint = turn.taint ?? agent.turns.taint
    if (!taint || !sends) return { needed: false, reasons: [], reasonText: '', summary: '', detail: '' }
    const what =
      ours === 'status'
        ? 'Shows a status note to the whole office'
        : this.isForOperator(agent, input)
          ? 'Sends text to the office chat'
          : 'Sends text to other agents'
    const c = leaves(`${what} after this session ${taint}`)
    return this.describe(agent, input, c, this.core.deps.needsApproval(c, level))
  }

  private isForOperator(agent: LocalAgent, input: HookInput): boolean {
    const { to, message_id: id } = input.toolInput
    if (typeof to === 'string') return isOperatorName(to)
    const original = typeof id === 'string' ? this.core.inbox.get(agent.agentId).get(id) : undefined
    return original !== undefined && isOfficeChat(original.envelope)
  }

  /**
   * Why the turn's text may not go to the operator on its own: the private read after which a `reply` with it
   * would need approval. undefined when it may.
   */
  holdsBack(agent: LocalAgent, promptId: string | undefined): string | undefined {
    const turn = agent.turns.forPrompt(promptId)
    const kind = this.gateKind(agent, turn, undefined)
    const taint = turn.taint ?? agent.turns.taint
    if (!kind || !taint) return undefined
    const c = leaves(`Sends text to the office chat after this session ${taint}`)
    return this.core.deps.needsApproval(c, this.levelFor(agent, kind)) ? taint : undefined
  }

  /**
   * classify + needsApproval at `level`. Paths are resolved against the folder the call runs in (the hook's
   * cwd: a `cd` earlier in the session moves it), the project root stays the agent's. `record` keeps what
   * the call writes and reads, so later calls in the conversation are judged with it.
   */
  private gate(
    agent: LocalAgent,
    input: HookInput,
    turn: TurnState,
    level: Level,
    record: boolean,
  ): GateResult {
    const core = this.core
    const tool = input.toolName ?? 'tool'
    let needed = true
    let reasons: string[] = []
    try {
      const c = this.classify(agent, input)
      if (record) {
        if (c.writes && c.writes.length > 0) agent.turns.noteWrites(c.writes)
        if (c.taint) agent.turns.noteTaint(turn, c.taint)
        // A local service (an admin API, a metrics or key-value endpoint) can hand out secrets too: later
        // sends to colleagues need approval, even though the fetch itself is not risky.
        const local = localFetchHost(tool, input.toolInput)
        if (local) agent.turns.noteTaint(turn, `reads a page from ${local} (a service on this computer)`)
      }
      needed = core.deps.needsApproval(c, level)
      reasons = c.reasons.length > 0 ? c.reasons : ['this agent may only read without asking']
    } catch (e) {
      core.log.error('classifier failed; treating the call as risky', {
        error: e instanceof Error ? e.message : String(e),
      })
      reasons = ['the policy check failed']
    }
    return this.describe(agent, input, { category: 'unknown', risky: needed, reasons }, needed)
  }

  /**
   * The user's own turn before any colleague text came in: nothing is asked or refused. A secret it reads stays
   * in the context, though, and a later turn that a colleague starts could send it. Only secrets count here:
   * reading some other file outside the project is everyday work, and would make every later message ask.
   */
  private noteSecretRead(agent: LocalAgent, input: HookInput, turn: TurnState): void {
    if (agent.turns.taint || !input.toolName) return
    try {
      const c = this.classify(agent, input)
      if (c.risky && c.taint) agent.turns.noteTaint(turn, c.taint)
    } catch (e) {
      this.core.log.warn('could not check what a tool call reads', { error: errorMessage(e) })
    }
  }

  private classify(agent: LocalAgent, input: HookInput): Classification {
    const { deps } = this.core
    const written = agent.turns.written
    return deps.classify(
      { toolName: input.toolName ?? 'tool', input: input.toolInput },
      {
        cwd: input.cwd ?? agent.cwd,
        projectRoot: agent.projectRoot,
        home: deps.userHome,
        installed: installedIn(agent.projectRoot),
        ...(written ? { written } : {}),
      },
    )
  }

  private describe(agent: LocalAgent, input: HookInput, c: Classification, needed: boolean): GateResult {
    const core = this.core
    const tool = input.toolName ?? 'tool'
    const reasons = c.reasons
    const line = callSummary(tool, input.toolInput, input.cwd ?? agent.cwd)
    const summary = oneLine(core.scrubText(`${tool}: ${line}`.replace(/\s+/g, ' ')).text, 200)
    let detail = ''
    try {
      detail = core.scrubText(JSON.stringify(input.toolInput, null, 1)).text.slice(0, 4000)
    } catch {}
    const safeReasons = reasons.map((r) => core.scrubText(r).text.slice(0, 200)).slice(0, 10)
    return { needed, reasons: safeReasons, reasonText: safeReasons.join('; '), summary, detail }
  }
}
