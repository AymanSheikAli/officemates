import { canonicalJson } from '../shared/canonical'
import { sha256Hex } from '../shared/crypto'
import { ID_PATTERNS, newApprovalId } from '../shared/ids'
import type { LocalApprovalInfo } from '../shared/ipc'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'
import type { ApprovalRequest, DeviceToHubFrame } from '../shared/protocol'
import { cleanLine } from '../shared/text'
import type { ExactInput } from './approval-fields'

// Approvals the daemon asks for. Whether the office may answer them is this machine's own setting,
// policy.remoteApprovals ('off' unless its owner changed it).
//
// A resident has no window to ask in, so its hook holds until someone decides or the approval expires:
//   'off': only this machine decides, through `officemates approvals` over the owner-only socket. The office gets
//     a read-only card (kind terminal) that names that command, and approval.decision frames are ignored.
//   'on': the office decides as well; whichever decision comes first wins.
//
// Any other session asks in its own window:
//   'off': the office gets a read-only card that says so.
//   'on': the office can answer too (kind blocking, inWindow). Claude Code shows its question at once and takes
//     the answer of its PermissionRequest hook when that comes first. Without an answer from the office the
//     window decides alone: nothing the daemon does or fails to do can allow a call.
//
// What a call would do goes to the office in full only when the office can answer. A read-only card has one line
// about it, such as the path of a file or the start of a command.

export type BlockingOutcome = 'allow' | 'deny' | 'expired' | 'unavailable'
export type RemoteApprovals = 'on' | 'off'

type FrameWithoutReq = DistributiveOmit<Exclude<DeviceToHubFrame, { t: 'auth' }>, 'reqId'>
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface ApprovalTransport {
  connected(): boolean
  request(frame: FrameWithoutReq, timeoutMs?: number): Promise<unknown>
  send(frame: FrameWithoutReq): boolean
}

/** The machine-local settings an approval depends on. Read at request time. */
export interface ApprovalPolicy {
  remoteApprovals(): RemoteApprovals
  /** This machine's name, for the read-only card the office shows. */
  machine(): string
  /** The tool input as the office shows it. Undefined for an office before 0.2, which takes only `detail`. */
  exact?(toolInput: Record<string, unknown> | undefined): ExactInput | undefined
}

export interface ApprovalInput {
  agentId: string
  tool: string
  summary: string
  detail: string
  reasons: string[]
  triggeredBy?: string
  /** Who sent that message, as this machine labels them. */
  triggeredByLabel?: string
  /**
   * The exact tool input, absent when the hook did not carry it. It ties a remembered allow to the very same
   * call and `officemates approvals` shows it in full. An office that can answer gets it without its secrets.
   */
  toolInput?: Record<string, unknown>
  /** The hook that asks. A PermissionRequest may reuse the allow its call got at PreToolUse. */
  event?: 'PreToolUse' | 'PermissionRequest'
}

interface Waiter {
  agentId: string
  resolve: (o: BlockingOutcome) => void
  timer: NodeJS.Timeout
  /** The office may decide too (remoteApprovals was 'on' when the request was made). */
  office: boolean
  /** The hub recorded the card, so it must hear when the approval ends here. */
  shown: boolean
  info: LocalApprovalInfo
  /** The session asks in its own window too. */
  window?: WindowQuestion
}

interface WindowQuestion {
  /** Names the exact call (callKey), when it is known. */
  call: string | undefined
  /** The subagent whose thread stands still. Undefined: the main thread. */
  subagentId: string | undefined
}

/**
 * Claude Code asks again (PermissionRequest) after a PreToolUse allow when the call touches one of its own
 * sensitive paths. The allow is kept this long, for that one follow-up only.
 */
export const REMEMBER_ALLOW_MS = 60_000
const REMEMBERED_MAX = 200
/** How much longer than the hub the daemon waits for a decision, in case the connection is gone. */
const OVERDUE_MS = 15_000
/** Tool inputs larger than this are not kept for `officemates approvals list` (the IPC line limit). */
const LISTED_INPUT_MAX = 256 * 1024

/** The line on a read-only office card that says where the decision is made. */
export function decideHereReason(machine: string, approvalId: string): string {
  return `Only ${machine} can allow this: officemates approvals allow ${approvalId} (or deny ${approvalId})`
}

const TOOL_MAX = 100

/** `exact` is undefined for an office before 0.2, which refuses a request with a field it does not know. */
function clampRequest(
  input: ApprovalInput,
  exact: ExactInput | undefined,
  approvalId: string,
  kind: 'blocking' | 'terminal',
  expiresAt: number,
  lead?: string,
): ApprovalRequest {
  const reasons = input.reasons.slice(0, lead ? 9 : 10).map((r) => r.slice(0, 200))
  const req: ApprovalRequest = {
    approvalId,
    agentId: input.agentId,
    kind,
    tool: input.tool.slice(0, TOOL_MAX),
    summary: input.summary.slice(0, 200),
    detail: '',
    reasons: lead ? [lead.slice(0, 200), ...reasons] : reasons,
    expiresAt,
  }
  // Only real message ids: turns can also be influenced by artifact content.
  if (input.triggeredBy && ID_PATTERNS.message.test(input.triggeredBy)) req.triggeredBy = input.triggeredBy
  if (exact && input.triggeredByLabel) req.triggeredByLabel = cleanLine(input.triggeredByLabel, 200)
  if (kind === 'terminal') return req
  req.detail = input.detail.slice(0, 4000)
  if (!exact) return req
  return { ...req, ...exact, complete: exact.complete && input.tool.length <= TOOL_MAX }
}

/** Identity of one tool call: agent, tool and the exact input. Undefined when the input is unknown. */
export function callKey(input: Pick<ApprovalInput, 'agentId' | 'tool' | 'toolInput'>): string | undefined {
  if (!input.toolInput) return undefined
  try {
    return sha256Hex(`${input.agentId}\n${input.tool}\n${canonicalJson(input.toolInput)}`)
  } catch {
    return undefined
  }
}

function listedInput(input: ApprovalInput): Pick<LocalApprovalInfo, 'input' | 'inputChars'> {
  if (!input.toolInput) return {}
  let chars: number
  try {
    chars = JSON.stringify(input.toolInput).length
  } catch {
    return {}
  }
  return chars <= LISTED_INPUT_MAX ? { input: input.toolInput, inputChars: chars } : { inputChars: chars }
}

function cardOf(
  input: ApprovalInput,
): Omit<LocalApprovalInfo, 'approvalId' | 'createdAt' | 'expiresAt' | 'office'> {
  return {
    agentId: input.agentId,
    tool: input.tool,
    summary: input.summary,
    detail: input.detail,
    reasons: input.reasons,
    ...(input.triggeredBy ? { triggeredBy: input.triggeredBy } : {}),
    ...(input.triggeredByLabel ? { triggeredByLabel: input.triggeredByLabel } : {}),
    ...listedInput(input),
  }
}

const DEFAULT_POLICY: ApprovalPolicy = { remoteApprovals: () => 'on', machine: () => 'this machine' }

export class ApprovalManager {
  private readonly waiters = new Map<string, Waiter>()
  /** Decisions already applied (the hub re-sends recent ones after a reconnect). */
  private readonly decided = new Set<string>()
  private readonly terminal = new Map<string, Map<string, string>>()
  /** Calls allowed at PreToolUse: key -> until when a PermissionRequest for the same call may reuse it. */
  private readonly remembered = new Map<string, { agentId: string; until: number }>()

  constructor(
    private readonly transport: ApprovalTransport,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
    private readonly policy: ApprovalPolicy = DEFAULT_POLICY,
  ) {}

  /**
   * Holds until someone decides. With remoteApprovals 'on' it fails closed without a hub (nobody could
   * decide); with 'off' the decision is made on this machine, so the hub is not needed.
   */
  async requestBlocking(
    input: ApprovalInput,
    ttlMs: number = LIMITS.APPROVAL_TTL_DEFAULT_MS,
    signal?: AbortSignal,
  ): Promise<BlockingOutcome> {
    const key = callKey(input)
    if (input.event === 'PermissionRequest' && key && this.takeRemembered(key)) {
      this.log.info('allowed again: the same call was approved at PreToolUse', {
        agentId: input.agentId,
        tool: input.tool,
      })
      return 'allow'
    }
    const office = this.policy.remoteApprovals() === 'on'
    if (office && !this.transport.connected()) return 'unavailable'
    if (signal?.aborted) return 'deny'
    const now = this.now()
    const approvalId = newApprovalId(now)
    const expiresAt = now + ttlMs
    const info = { ...cardOf(input), approvalId, createdAt: now, expiresAt, office }
    // Office: the hub expires the approval and sends deny; the timer only covers a lost connection.
    // Local: the timer is the only clock.
    const outcome = this.wait(info, office ? ttlMs + OVERDUE_MS : ttlMs)
    const onAbort = () => this.settle(approvalId, 'deny', true)
    signal?.addEventListener('abort', onAbort, { once: true })
    const exact = this.policy.exact?.(input.toolInput)
    if (office) {
      const req = clampRequest(input, exact, approvalId, 'blocking', expiresAt)
      if (!(await this.show(approvalId, req))) this.settle(approvalId, 'unavailable', false)
    } else {
      // Read-only in the office: it can see the request but only this machine decides.
      const lead = decideHereReason(this.policy.machine(), approvalId)
      void this.show(approvalId, clampRequest(input, exact, approvalId, 'terminal', expiresAt, lead))
      this.log.info('approval waits for a decision on this machine', {
        approvalId,
        agentId: input.agentId,
        tool: input.tool,
      })
    }
    const result = await outcome
    signal?.removeEventListener('abort', onAbort)
    if (result === 'allow' && input.event === 'PreToolUse' && key) this.remember(key, input.agentId)
    return result
  }

  /**
   * A session that asks in its own window. Resolves with the answer of the office, or with undefined when only
   * the window counts: this machine takes no decisions from the office, nobody answered there in time, or the
   * person answered in the window. `signal`: Claude Code gave up on the question (Esc, or it quit).
   */
  async requestInWindow(
    input: ApprovalInput,
    signal: AbortSignal,
    subagentId?: string,
  ): Promise<'allow' | 'deny' | undefined> {
    // Without the exact input (an office before 0.2) the operator could not see what they allow.
    const exact = this.policy.exact?.(input.toolInput)
    if (this.policy.remoteApprovals() === 'off' || !exact || !this.transport.connected()) {
      this.openTerminal(input)
      return undefined
    }
    if (signal.aborted) return undefined
    const now = this.now()
    const approvalId = newApprovalId(now)
    const expiresAt = now + LIMITS.WINDOW_APPROVAL_TTL_MS
    const info = { ...cardOf(input), approvalId, createdAt: now, expiresAt, office: true }
    const outcome = this.wait(info, LIMITS.WINDOW_APPROVAL_TTL_MS + OVERDUE_MS, {
      call: callKey(input),
      subagentId,
    })
    const onAbort = () => this.settle(approvalId, 'unavailable', true)
    signal.addEventListener('abort', onAbort, { once: true })
    const req = clampRequest(input, exact, approvalId, 'blocking', expiresAt)
    if (!(await this.show(approvalId, { ...req, inWindow: true })))
      this.settle(approvalId, 'unavailable', false)
    const result = await outcome
    signal.removeEventListener('abort', onAbort)
    return result === 'allow' || result === 'deny' ? result : undefined
  }

  /** Whether the office can answer a session's own question, so that it pays to remember which call is which. */
  get officeAnswers(): boolean {
    return this.policy.remoteApprovals() === 'on' && this.transport.connected()
  }

  /**
   * The call ran or failed: whoever sits at the window allowed it. Ends the oldest question that this thread (the
   * main one without `subagentId`) asked about it. Another thread may still wait for an answer to the same call.
   */
  answeredInWindow(agentId: string, call: string, subagentId?: string): void {
    for (const [id, w] of this.waiters) {
      if (w.agentId !== agentId || w.window?.call !== call || w.window.subagentId !== subagentId) continue
      this.settle(id, 'unavailable', true)
      return
    }
  }

  /** A thread goes on (the main one without `subagentId`), so nothing it asked in the window is open any more. */
  threadGoesOn(agentId: string, subagentId?: string): void {
    for (const [id, w] of this.waiters) {
      if (w.agentId === agentId && w.window && w.window.subagentId === subagentId)
        this.settle(id, 'unavailable', true)
    }
  }

  /** The session asks something in its window that the office could answer. */
  asksInWindow(agentId: string): boolean {
    return [...this.waiters.values()].some((w) => w.agentId === agentId && w.window !== undefined)
  }

  /** Everything the office shows as waiting on this machine. */
  shownIds(): string[] {
    const waiting = [...this.waiters].filter(([, w]) => w.shown).map(([id]) => id)
    return [...waiting, ...[...this.terminal.values()].flatMap((open) => [...open.keys()])]
  }

  private wait(
    info: LocalApprovalInfo,
    timeoutMs: number,
    window?: WindowQuestion,
  ): Promise<BlockingOutcome> {
    const { approvalId, agentId, office } = info
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(approvalId, 'expired', true), timeoutMs)
      timer.unref()
      this.waiters.set(approvalId, {
        agentId,
        resolve,
        timer,
        office,
        shown: false,
        info,
        ...(window ? { window } : {}),
      })
    })
  }

  /** Puts the card in the office. False when the hub did not take it. */
  private async show(approvalId: string, req: ApprovalRequest): Promise<boolean> {
    if (!this.transport.connected()) return false
    try {
      await this.transport.request({ t: 'approval.request', approval: req })
    } catch (e) {
      const level = req.kind === 'blocking' ? 'warn' : 'debug'
      this.log[level]('approval request failed', { error: e instanceof Error ? e.message : String(e) })
      return false
    }
    const w = this.waiters.get(approvalId)
    if (w) w.shown = true
    // Decided while the request was on its way: take the card down again.
    else this.transport.send({ t: 'approval.cancel', approvalId })
    return true
  }

  /** approval.decision from the hub. Counts only for approvals the office may decide. */
  onDecision(approvalId: string, decision: 'allow' | 'deny', by: string): void {
    if (this.decided.has(approvalId)) return
    const w = this.waiters.get(approvalId)
    if (!w) return
    if (!w.office) {
      const data = { approvalId, decision, by }
      if (decision === 'deny' && by === 'system')
        this.log.info('ignored the office expiring an approval this machine decides itself', data)
      else
        this.log.error(
          'SECURITY: ignored an office decision for an approval only this machine may decide (policy.remoteApprovals is off)',
          data,
        )
      return
    }
    this.log.info('approval decided', { approvalId, decision, by })
    this.settle(approvalId, decision === 'allow' ? 'allow' : by === 'system' ? 'expired' : 'deny', false)
  }

  /**
   * A decision made on this machine (`officemates approvals`). Undefined when nothing waits under that id. A
   * session with a window is answered there, so no program on this machine can answer it with that command.
   */
  decideLocal(approvalId: string, decision: 'allow' | 'deny'): LocalApprovalInfo | undefined {
    const w = this.waiters.get(approvalId)
    if (!w || w.window) return undefined
    this.log.info('approval decided on this machine', {
      approvalId,
      decision,
      agentId: w.agentId,
      tool: w.info.tool,
    })
    this.settle(approvalId, decision, true)
    return w.info
  }

  /** What `officemates approvals` can decide right now, oldest first. */
  list(): LocalApprovalInfo[] {
    return [...this.waiters.values()]
      .filter((w) => !w.window)
      .map((w) => w.info)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  get(approvalId: string): LocalApprovalInfo | undefined {
    const w = this.waiters.get(approvalId)
    return w?.window ? undefined : w?.info
  }

  /** Shows a terminal approval in the office; one per agent and tool at a time. */
  openTerminal(input: ApprovalInput): void {
    if (!this.transport.connected()) return
    let open = this.terminal.get(input.agentId)
    if (!open) {
      open = new Map()
      this.terminal.set(input.agentId, open)
    }
    if ([...open.values()].includes(input.tool)) return
    const approvalId = newApprovalId(this.now())
    open.set(approvalId, input.tool)
    const exact = this.policy.exact?.(input.toolInput)
    const req = clampRequest(input, exact, approvalId, 'terminal', this.now() + 30 * 60_000)
    this.transport.request({ t: 'approval.request', approval: req }).catch((e: unknown) => {
      open?.delete(approvalId)
      this.log.debug('terminal approval not recorded', { error: e instanceof Error ? e.message : String(e) })
    })
  }

  /** The user answered in the terminal (a tool ran or failed, or the turn ended). */
  resolveTerminal(agentId: string): void {
    const open = this.terminal.get(agentId)
    if (!open || open.size === 0) return
    for (const approvalId of open.keys()) this.transport.send({ t: 'approval.cancel', approvalId })
    open.clear()
  }

  /** The agent went away: blocking holds answer deny, everything asked in a window is withdrawn. */
  cancelAgent(agentId: string): void {
    for (const [id, w] of this.waiters) {
      if (w.agentId === agentId) this.settle(id, w.window ? 'unavailable' : 'deny', true)
    }
    for (const [key, r] of this.remembered) if (r.agentId === agentId) this.remembered.delete(key)
    this.resolveTerminal(agentId)
  }

  closeAll(): void {
    for (const id of [...this.waiters.keys()]) this.settle(id, 'unavailable', false)
  }

  private remember(key: string, agentId: string): void {
    const now = this.now()
    for (const [k, r] of this.remembered) if (r.until < now) this.remembered.delete(k)
    this.remembered.delete(key)
    this.remembered.set(key, { agentId, until: now + REMEMBER_ALLOW_MS })
    while (this.remembered.size > REMEMBERED_MAX) {
      const oldest = this.remembered.keys().next().value
      if (oldest === undefined) break
      this.remembered.delete(oldest)
    }
  }

  /** Single use: the allow is gone once a PermissionRequest took it. */
  private takeRemembered(key: string): boolean {
    const r = this.remembered.get(key)
    if (!r) return false
    this.remembered.delete(key)
    return r.until >= this.now()
  }

  /** `withdraw`: tell the hub the card is over (it did not decide it). */
  private settle(approvalId: string, outcome: BlockingOutcome, withdraw: boolean): void {
    const w = this.waiters.get(approvalId)
    if (!w) return
    this.waiters.delete(approvalId)
    clearTimeout(w.timer)
    this.decided.add(approvalId)
    if (this.decided.size > 1000) this.decided.clear()
    if (withdraw && w.shown) this.transport.send({ t: 'approval.cancel', approvalId })
    w.resolve(outcome)
  }
}
