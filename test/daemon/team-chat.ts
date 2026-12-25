import type { HubHandle } from '../../src/hub'
import type { HubCore } from '../../src/hub/core'
import type { OfficematesError } from '../../src/shared/errors'
import { type Approval, type Envelope, type Target, TEAM_ROOM_ID } from '../../src/shared/protocol'
import { waitFor } from './helpers'

// The operator's side of the office, on an in-process hub: writes to agents, collects what they write, and
// answers what they ask.

const TEAM: Target = { kind: 'room', roomId: TEAM_ROOM_ID }

export class TeamChat {
  /** Everything agents wrote to the operator, in the order it reached the hub. */
  readonly written: Envelope[] = []
  /** Set to make the hub refuse what agents write. */
  refuse: OfficematesError | undefined
  private readonly core: HubCore

  constructor(hub: HubHandle) {
    this.core = hub.core as HubCore
    const { messaging } = this.core
    const agentSend = messaging.agentSend.bind(messaging)
    messaging.agentSend = (deviceId, env, now) => {
      if (env.to.kind !== 'room' || env.to.roomId !== TEAM_ROOM_ID) return agentSend(deviceId, env, now)
      if (this.refuse) throw this.refuse
      const result = agentSend(deviceId, env, now)
      this.written.push(env)
      return result
    }
  }

  /** The operator writes to one or more agents. Returns the message id. */
  say(agents: readonly { agentId: string }[], text: string, opts: { replyTo?: string } = {}): string {
    const recipients = agents.map((a) => a.agentId)
    return this.core.messaging.operatorSay(TEAM, text, Date.now(), { recipients, ...opts }).envelope.id
  }

  /** Whether the hub counts the agent of that machine as there. */
  isOnline(deviceId: string, agentId: string): boolean {
    return this.core.devices.has(deviceId) && this.core.db.getAgent(agentId)?.online === true
  }

  answersTo(messageId: string): Envelope[] {
    return this.written.filter((e) => e.replyTo === messageId)
  }

  /** The card of what an agent asks right now. */
  question(agent: { agentId: string }, timeoutMs = 20_000): Promise<Approval> {
    const pending = () => this.core.db.listPendingApprovals().find((a) => a.agentId === agent.agentId)
    return waitFor(pending, timeoutMs, 'a question in the office')
  }

  approval(approvalId: string): Approval | undefined {
    return this.core.db.getApproval(approvalId)
  }

  decide(a: Approval, decision: 'allow' | 'deny'): void {
    this.core.approvals.decide(a.approvalId, decision, Date.now())
  }
}
