import { OfficematesError } from '../shared/errors'
import type { Approval, ApprovalRequest } from '../shared/protocol'
import type { HubCore } from './core'
import { SlidingWindowLimiter } from './ratelimit'

/** Longest an approval may stay open. */
export const APPROVAL_TTL_MAX_MS = 24 * 60 * 60_000
/** Decisions are re-sent to a reconnecting machine for this long. */
const DECISION_REPLAY_MS = 10 * 60_000

export class Approvals {
  private readonly perAgent = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }])
  private readonly perDevice = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }])

  constructor(private readonly core: HubCore) {}

  prune(now: number): void {
    this.perAgent.prune(now)
    this.perDevice.prune(now)
  }

  /** Each request toasts the operator: an agent or a machine may not flood them. */
  private rateCheck(agentId: string, deviceId: string, now: number): void {
    const { approvalsPerAgentPerMinute, approvalsPerDevicePerMinute } = this.core.limits
    const mine = [{ windowMs: 60_000, max: approvalsPerAgentPerMinute }]
    const machine = [{ windowMs: 60_000, max: approvalsPerDevicePerMinute }]
    const wait = Math.max(
      this.perAgent.retryAfter(agentId, now, mine),
      this.perDevice.retryAfter(deviceId, now, machine),
    )
    if (wait > 0) {
      throw new OfficematesError('rate_limited', 'too many approval requests; try again shortly', {
        retryAfterMs: wait,
      })
    }
    this.perAgent.hit(agentId, now, mine)
    this.perDevice.hit(deviceId, now, machine)
  }

  private get db() {
    return this.core.db
  }

  private publish(approvalId: string): Approval | undefined {
    const a = this.db.getApproval(approvalId)
    if (a) this.core.toUis({ t: 'approval.update', approval: a })
    return a
  }

  request(deviceId: string, req: ApprovalRequest, now: number): Approval {
    const agent = this.core.directory.ownAgent(deviceId, req.agentId)
    if (this.db.getApproval(req.approvalId)) throw new OfficematesError('conflict', 'duplicate approval id')
    if (req.expiresAt <= now) throw new OfficematesError('bad_request', 'expiresAt is in the past')
    this.rateCheck(agent.id, deviceId, now)
    const approval: Approval = {
      ...req,
      expiresAt: Math.min(req.expiresAt, now + APPROVAL_TTL_MAX_MS),
      deviceId,
      status: 'pending',
      createdAt: now,
    }
    this.db.insertApproval(approval)
    this.publish(approval.approvalId)
    this.core.toast('info', `${this.core.handleOf(agent.id)} asks for approval: ${req.summary}`)
    return approval
  }

  cancel(deviceId: string, approvalId: string, now: number): void {
    const a = this.db.getApproval(approvalId)
    if (!a) throw new OfficematesError('not_found', 'unknown approval')
    if (a.deviceId !== deviceId)
      throw new OfficematesError('forbidden', 'approval belongs to another machine')
    if (this.db.settleApproval(approvalId, 'cancelled', now, 'device')) this.publish(approvalId)
  }

  cancelForDevice(deviceId: string, now: number): void {
    for (const a of this.db.listPendingApprovalsForDevice(deviceId)) {
      if (this.db.settleApproval(a.approvalId, 'cancelled', now, 'system')) this.publish(a.approvalId)
    }
  }

  /** Operator decision, forwarded to the machine that asked. */
  decide(approvalId: string, decision: 'allow' | 'deny', now: number): Approval {
    const a = this.db.getApproval(approvalId)
    if (!a) throw new OfficematesError('not_found', 'unknown approval')
    if (a.status !== 'pending') throw new OfficematesError('conflict', `this approval is already ${a.status}`)
    if (a.kind === 'terminal') {
      throw new OfficematesError('conflict', "this approval is answered in the agent's terminal")
    }
    const by = this.core.identity.operatorId
    if (!this.db.settleApproval(approvalId, decision === 'allow' ? 'allowed' : 'denied', now, by)) {
      throw new OfficematesError('conflict', 'this approval was already settled')
    }
    this.core.toDevice(a.deviceId, { t: 'approval.decision', approvalId, decision, by, ts: now })
    this.core.audit('operator', 'approval.decide', approvalId, {
      decision,
      tool: a.tool,
      agentId: a.agentId,
      deviceId: a.deviceId,
    })
    return this.publish(approvalId) ?? a
  }

  /** Expired approvals count as a denial for the waiting machine. */
  expire(now: number): void {
    for (const a of this.db.listDuePendingApprovals(now)) {
      if (!this.db.settleApproval(a.approvalId, 'expired', now, 'system')) continue
      this.core.toDevice(a.deviceId, {
        t: 'approval.decision',
        approvalId: a.approvalId,
        decision: 'deny',
        by: 'system',
        ts: now,
      })
      this.publish(a.approvalId)
    }
  }

  /** A machine that was offline when a decision came in still learns about it. Machines dedupe by id. */
  resendDecisions(deviceId: string, now: number): void {
    for (const a of this.db.listDecidedApprovalsForDevice(deviceId, now - DECISION_REPLAY_MS)) {
      this.core.toDevice(deviceId, {
        t: 'approval.decision',
        approvalId: a.approvalId,
        decision: a.status === 'allowed' ? 'allow' : 'deny',
        by: a.decidedBy ?? 'system',
        ts: a.decidedAt ?? now,
      })
    }
  }
}
