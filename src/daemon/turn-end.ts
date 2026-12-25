import { errorMessage } from '../shared/errors'
import type { HookResult } from '../shared/ipc'
import { cutAnswer } from './answers'
import type { DaemonCore } from './core'
import { reminderText } from './format'
import type { ToolGate } from './gate'
import { Handoff } from './ipc-server'
import { isOfficeChat } from './operator-chat'
import { contextOutput, NOOP } from './outputs'
import type { HookInput } from './payload'
import type { LocalAgent } from './registry'

// The end of a turn (Claude Code's Stop and StopFailure hooks): what the operator gets to read, whether the
// turn goes on because something still waits, and the session going idle.

/** Ids of the tasks a Stop hook lists as still running. */
function taskIds(tasks: readonly unknown[]): string[] {
  return tasks.flatMap((t) => {
    const id = (t as { id?: unknown } | null)?.id
    return typeof id === 'string' ? [id] : []
  })
}

/** Claude Code's kinds of API errors (StopFailure `error`) in words for the office. */
const FAILURES: Record<string, string> = {
  rate_limit: 'rate limit',
  billing_error: 'billing',
  overloaded: 'service overloaded',
  server_error: 'server error',
  authentication_failed: 'not signed in',
  oauth_org_not_allowed: 'not signed in',
  cloud_credential_error: 'not signed in',
  account_on_hold: 'account on hold',
  verification_required: 'account check needed',
  invalid_request: 'request refused',
  model_not_found: 'model not found',
  max_output_tokens: 'answer too long',
}

function failureNote(error: string | undefined): string {
  return FAILURES[error ?? ''] ?? 'error'
}

/** Something to send once the hook has its answer: sending must not hold up the session. */
type Outgoing = () => void

export class TurnEnd {
  constructor(
    private readonly core: DaemonCore,
    private readonly gate: ToolGate,
  ) {}

  /** The turn is over, so nothing it asked its user is still open. */
  private questionsAnswered(agent: LocalAgent): void {
    this.core.approvals.resolveTerminal(agent.agentId)
    this.core.approvals.threadGoesOn(agent.agentId)
  }

  stop(agent: LocalAgent, input: HookInput): HookResult | Handoff {
    this.questionsAnswered(agent)
    const outgoing = [this.finalAnswer(agent, input)]
    const goesOn = this.deliverWaiting(agent, input) ?? this.remind(agent, input, outgoing)
    const reply = goesOn ?? this.endTurn(agent, input)
    const send = outgoing.filter((o) => o !== undefined)
    if (send.length === 0) return reply
    return new Handoff(reply instanceof Handoff ? reply.result : reply, (delivered) => {
      if (reply instanceof Handoff) reply.done(delivered)
      for (const o of send) o()
    })
  }

  /**
   * A Stop the daemon was not there for, which the session's MCP server kept. The turn is long over: its text
   * can still go to the operator, but nothing can be handed to the session any more.
   */
  late(agent: LocalAgent, input: HookInput): HookResult {
    this.finalAnswer(agent, input)?.()
    if (agent.operatorChat.isCurrent(input.promptId)) this.endTurn(agent, input)
    return { exitCode: 0, stdout: NOOP }
  }

  failure(agent: LocalAgent, input: HookInput): HookResult {
    this.questionsAnswered(agent)
    // The office shows it, so the operator sees why there is no answer.
    agent.transientNote = failureNote(input.error)
    this.idle(agent)
    return { exitCode: 0, stdout: NOOP }
  }

  /** The turn's final text on its way to the operator, when one of their messages started the turn. */
  private finalAnswer(agent: LocalAgent, input: HookInput): Outgoing | undefined {
    const text = input.lastAssistantMessage ?? ''
    const final = agent.operatorChat.finalText(
      input.promptId,
      text.trim() ? text : '',
      taskIds(input.backgroundTasks),
    )
    if (!final) return undefined
    const taint = this.gate.holdsBack(agent, input.promptId)
    return () => this.post(agent, final.replyTo, taint ? this.heldBack(taint) : final.text)
  }

  private heldBack(taint: string): string {
    return `My answer was held back on ${this.core.machine}: this session ${taint}, so what it says needs a check there first.`
  }

  private post(agent: LocalAgent, replyTo: string, text: string): void {
    const { core } = this
    try {
      const scrubbed = core.scrubText(text)
      core.answers.post({
        agentId: agent.agentId,
        replyTo,
        text: cutAnswer(scrubbed.text, `The full answer is in the session on ${core.machine}.`),
        redactions: scrubbed,
      })
    } catch (e) {
      core.log.warn('could not send an answer to the operator', { error: errorMessage(e) })
    }
  }

  /** Keeps a turn going that would end with messages waiting. */
  private deliverWaiting(agent: LocalAgent, input: HookInput): Handoff | undefined {
    const { core } = this
    if (core.mirror.policy.paused || input.stopHookActive) return undefined
    if (!core.hasPending(agent) || core.fuseTripped(agent)) return undefined
    const taken = core.takeBatch(agent, 'Stop')
    if (!taken) return undefined
    agent.turns.noteContinuation()
    const first = core.influenceOf(taken.batch)
    if (first) agent.turns.markInfluenced(input.promptId, first)
    if (taken.batch.included.some((i) => !isOfficeChat(i.item.envelope)))
      agent.operatorChat.continuedForOthers()
    const { text, systemMessage } = taken.batch
    return core.handoff(this.goOn(agent, input, text, systemMessage), taken.delivery)
  }

  /** Keeps a turn going that would end without an answer the operator waits for, once per message. */
  private remind(
    agent: LocalAgent,
    input: HookInput,
    outgoing: (Outgoing | undefined)[],
  ): Handoff | undefined {
    if (this.core.mirror.policy.paused) return undefined
    const { remind, gaveUp } = agent.operatorChat.unanswered()
    const taint = gaveUp.length > 0 ? this.gate.holdsBack(agent, input.promptId) : undefined
    const newest = gaveUp.at(-1)
    // It may well have tried: a reply that carries private data is refused where nobody can be asked.
    if (taint && newest) outgoing.push(() => this.post(agent, newest, this.heldBack(taint)))
    if (remind.length === 0) return undefined
    return new Handoff(this.goOn(agent, input, reminderText(remind)), (delivered) => {
      if (delivered) agent.operatorChat.reminded(remind)
    })
  }

  private goOn(agent: LocalAgent, input: HookInput, text: string, systemMessage?: string): HookResult {
    agent.busy = true
    this.core.setState(agent, 'working', null)
    return {
      exitCode: 0,
      stdout: contextOutput('Stop', text, systemMessage),
      turn: this.gate.turnInfo(agent, input.promptId),
    }
  }

  private endTurn(agent: LocalAgent, input: HookInput): HookResult {
    agent.operatorChat.turnEnded()
    this.idle(agent)
    return { exitCode: 0, stdout: NOOP, turn: this.gate.turnInfo(agent, input.promptId) }
  }

  /** The main thread is done, whatever still runs in the background. */
  private idle(agent: LocalAgent): void {
    this.core.setIdle(agent)
    // The listener started by this same hook picks up whatever is still pending.
    setImmediate(() => this.core.listeners.check(agent))
  }
}
