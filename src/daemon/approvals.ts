import { ID_PATTERNS, newApprovalId } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import type { Logger } from '../shared/log'
import type { ApprovalRequest, DeviceToHubFrame } from '../shared/protocol'

// Approvals the daemon asks the operator for.
// blocking: a resident's hook holds until the operator decides in the office UI (or the approval expires).
// terminal: informational. An interactive user answers Claude Code's own prompt in the terminal; the UI
// shows that the agent waits, and the daemon cancels it on the next PostToolUse, PostToolUseFailure or Stop.

export type BlockingOutcome = 'allow' | 'deny' | 'expired' | 'unavailable'

type FrameWithoutReq = DistributiveOmit<Exclude<DeviceToHubFrame, { t: 'auth' }>, 'reqId'>
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface ApprovalTransport {
  connected(): boolean
  request(frame: FrameWithoutReq, timeoutMs?: number): Promise<unknown>
  send(frame: FrameWithoutReq): boolean
}

export interface ApprovalInput {
  agentId: string
  tool: string
  summary: string
  detail: string
  reasons: string[]
  triggeredBy?: string
}

interface Waiter {
  agentId: string
  resolve: (o: BlockingOutcome) => void
  timer: NodeJS.Timeout
}

function clampRequest(
  input: ApprovalInput,
  approvalId: string,
  kind: 'blocking' | 'terminal',
  expiresAt: number,
): ApprovalRequest {
  const req: ApprovalRequest = {
    approvalId,
    agentId: input.agentId,
    kind,
    tool: input.tool.slice(0, 100),
    summary: input.summary.slice(0, 200),
    detail: input.detail.slice(0, 4000),
    reasons: input.reasons.slice(0, 10).map((r) => r.slice(0, 200)),
    expiresAt,
  }
  // Only real message ids: turns can also be influenced by artifact content.
  if (input.triggeredBy && ID_PATTERNS.message.test(input.triggeredBy)) req.triggeredBy = input.triggeredBy
  return req
}

export class ApprovalManager {
  private readonly waiters = new Map<string, Waiter>()
  /** Decisions already applied (the hub re-sends recent ones after a reconnect). */
  private readonly decided = new Set<string>()
  private readonly terminal = new Map<string, Map<string, string>>()

  constructor(
    private readonly transport: ApprovalTransport,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /** Holds until the operator decides. Fails closed: no hub, no approval. */
  async requestBlocking(
    input: ApprovalInput,
    ttlMs: number = LIMITS.APPROVAL_TTL_DEFAULT_MS,
    signal?: AbortSignal,
  ): Promise<BlockingOutcome> {
    if (!this.transport.connected()) return 'unavailable'
    if (signal?.aborted) return 'deny'
    const approvalId = newApprovalId(this.now())
    const req = clampRequest(input, approvalId, 'blocking', this.now() + ttlMs)
    const outcome = new Promise<BlockingOutcome>((resolve) => {
      // The hub expires the approval and sends deny; the local timer only covers a lost connection.
      const timer = setTimeout(() => this.settle(approvalId, 'expired'), ttlMs + 15_000)
      timer.unref()
      this.waiters.set(approvalId, { agentId: input.agentId, resolve, timer })
    })
    const onAbort = () => {
      this.transport.send({ t: 'approval.cancel', approvalId })
      this.settle(approvalId, 'deny')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await this.transport.request({ t: 'approval.request', approval: req })
    } catch (e) {
      this.log.warn('approval request failed', { error: e instanceof Error ? e.message : String(e) })
      this.settle(approvalId, 'unavailable')
    }
    const result = await outcome
    signal?.removeEventListener('abort', onAbort)
    return result
  }

  /** approval.decision from the hub. */
  onDecision(approvalId: string, decision: 'allow' | 'deny', by: string): void {
    if (this.decided.has(approvalId)) return
    if (!this.waiters.has(approvalId)) return
    this.log.info('approval decided', { approvalId, decision, by })
    this.settle(approvalId, decision === 'allow' ? 'allow' : by === 'system' ? 'expired' : 'deny')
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
    const req = clampRequest(input, approvalId, 'terminal', this.now() + 30 * 60_000)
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

  hasTerminal(agentId: string): boolean {
    return (this.terminal.get(agentId)?.size ?? 0) > 0
  }

  pendingCount(): number {
    return this.waiters.size
  }

  /** The agent went away: blocking holds answer deny, terminal ones are withdrawn. */
  cancelAgent(agentId: string): void {
    for (const [id, w] of this.waiters) {
      if (w.agentId !== agentId) continue
      this.transport.send({ t: 'approval.cancel', approvalId: id })
      this.settle(id, 'deny')
    }
    this.resolveTerminal(agentId)
  }

  closeAll(): void {
    for (const id of [...this.waiters.keys()]) this.settle(id, 'unavailable')
  }

  private settle(approvalId: string, outcome: BlockingOutcome): void {
    const w = this.waiters.get(approvalId)
    if (!w) return
    this.waiters.delete(approvalId)
    clearTimeout(w.timer)
    this.decided.add(approvalId)
    if (this.decided.size > 1000) this.decided.clear()
    w.resolve(outcome)
  }
}
