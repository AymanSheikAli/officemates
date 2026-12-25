import { showsEverything } from '../shared/approval'
import { OfficematesError } from '../shared/errors'
import { LIMITS } from '../shared/limits'
import type { Approval, ApprovalRequest } from '../shared/protocol'
import type { HubCore } from './core'
import { LOST_BY_MACHINE } from './db-rows'
import { SlidingWindowLimiter } from './ratelimit'

/** Longest an approval may stay open. */
export const APPROVAL_TTL_MAX_MS = 24 * 60 * 60_000
/** Decisions are re-sent to a reconnecting machine for this long. */
const DECISION_REPLAY_MS = 10 * 60_000

/** Only the office answers this one. The agent stands still, and a paused office denies it. */
const onlyHere = (a: Pick<Approval, 'kind' | 'inWindow'>): boolean => a.kind === 'blocking' && !a.inWindow

export class Approvals {
  private readonly perAgent = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }])
  private readonly perDevice = new SlidingWindowLimiter([{ windowMs: 60_000, max: 1 }])

  constructor(private readonly core: HubCore) {}

  prune(now: number): void {
    this.perAgent.prune(now)
    this.perDevice.prune(now)
  }

  /** Each request is a card in front of the operator: an agent or a machine may not flood them. */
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
    const size = req.fields?.reduce((n, f) => n + f.value.length, 0) ?? 0
    if (size > LIMITS.APPROVAL_FIELDS_TOTAL_MAX)
      throw new OfficematesError('too_large', 'the fields of this request are too long; cut them and say so')
    this.rateCheck(agent.id, deviceId, now)
    const approval: Approval = {
      ...req,
      expiresAt: Math.min(req.expiresAt, now + APPROVAL_TTL_MAX_MS),
      deviceId,
      status: 'pending',
      createdAt: now,
    }
    this.db.insertApproval(approval)
    if (onlyHere(req) && this.core.policy.paused) {
      // A paused office allows nothing: the request is shown, already denied.
      this.denyPending(approval, now)
      this.core.toast(
        'info',
        `Denied ${this.core.handleOf(agent.id)}'s request because the office is paused: ${req.summary}`,
      )
      return this.db.getApproval(approval.approvalId) ?? approval
    }
    this.publish(approval.approvalId)
    return approval
  }

  /** Settles a waiting blocking approval as denied by the hub and tells the machine. */
  private denyPending(a: Approval, now: number): boolean {
    if (!this.db.settleApproval(a.approvalId, 'denied', now, 'system')) return false
    this.core.toDevice(a.deviceId, {
      t: 'approval.decision',
      approvalId: a.approvalId,
      decision: 'deny',
      by: 'system',
      ts: now,
    })
    this.publish(a.approvalId)
    return true
  }

  /** Pause: every approval that only the office answers is denied. The others are still open in their windows. */
  denyAllPending(now: number): number {
    let denied = 0
    for (const a of this.db.listPendingApprovals()) {
      if (onlyHere(a) && this.denyPending(a, now)) denied++
    }
    return denied
  }

  cancel(deviceId: string, approvalId: string, now: number): void {
    const a = this.db.getApproval(approvalId)
    if (!a) throw new OfficematesError('not_found', 'unknown approval')
    if (a.deviceId !== deviceId)
      throw new OfficematesError('forbidden', 'approval belongs to another computer')
    if (this.db.settleApproval(approvalId, 'cancelled', now, 'device')) this.publish(approvalId)
  }

  cancelForDevice(deviceId: string, now: number): void {
    for (const a of this.db.listPendingApprovalsForDevice(deviceId)) {
      if (this.db.settleApproval(a.approvalId, 'cancelled', now, 'system')) this.publish(a.approvalId)
    }
  }

  /**
   * A machine is back and says what still waits there. Nobody waits for the rest (its daemon was restarted), and
   * what was decided while it was away is sent once more, however long ago that was.
   */
  reconcile(deviceId: string, waiting: readonly string[], now: number): void {
    const open = new Set(waiting)
    for (const a of this.db.listPendingApprovalsForDevice(deviceId)) {
      if (open.has(a.approvalId)) continue
      if (this.db.settleApproval(a.approvalId, 'cancelled', now, LOST_BY_MACHINE)) this.publish(a.approvalId)
    }
    for (const id of open) {
      const a = this.db.getApproval(id)
      if (a?.deviceId === deviceId && a.status !== 'pending') this.sendDecision(a, now)
    }
  }

  private sendDecision(a: Approval, now: number): void {
    this.core.toDevice(a.deviceId, {
      t: 'approval.decision',
      approvalId: a.approvalId,
      decision: a.status === 'allowed' ? 'allow' : 'deny',
      by: a.status === 'cancelled' ? 'system' : (a.decidedBy ?? 'system'),
      ts: a.decidedAt ?? now,
    })
  }

  /** Operator decision, forwarded to the machine that asked. */
  decide(approvalId: string, decision: 'allow' | 'deny', now: number): Approval {
    const a = this.db.getApproval(approvalId)
    if (!a) throw new OfficematesError('not_found', 'unknown approval')
    if (a.status !== 'pending') throw new OfficematesError('conflict', `this approval is already ${a.status}`)
    if (a.kind === 'terminal') {
      throw new OfficematesError('conflict', "this approval is answered in the agent's terminal")
    }
    if (decision === 'allow' && this.core.policy.paused) {
      throw new OfficematesError(
        'paused',
        'The office is paused, so nothing can be allowed. Click Resume first.',
      )
    }
    if (decision === 'allow' && !showsEverything(a)) {
      throw new OfficematesError(
        'conflict',
        'The office does not have all of this request, so it can only be denied here.',
      )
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
      ...(a.inputSha256 ? { inputSha256: a.inputSha256 } : {}),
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
    for (const a of this.db.listDecidedApprovalsForDevice(deviceId, now - DECISION_REPLAY_MS))
      this.sendDecision(a, now)
  }
}
