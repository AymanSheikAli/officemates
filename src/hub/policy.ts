import type { z } from 'zod'
import { OfficematesError } from '../shared/errors'
import { DEFAULT_POLICY, type Level, type PolicyBundle, PolicyBundleSchema } from '../shared/protocol'
import { CHAT_VERSION, isAtLeast } from '../shared/version'
import type { HubCore } from './core'

const StoredPolicySchema = PolicyBundleSchema.omit({ agents: true })
type StoredPolicy = z.infer<typeof StoredPolicySchema>
export type PolicyPatch = Partial<Omit<PolicyBundle, 'agents' | 'paused'>>

const META_KEY = 'policy'

/** Hub-wide policy. Per-agent level overrides live on the agent rows; `agents` is derived from them. */
export class PolicyService {
  private base: StoredPolicy

  constructor(private readonly core: HubCore) {
    this.base = this.load()
  }

  private load(): StoredPolicy {
    const raw = this.core.db.getMeta(META_KEY)
    const { agents: _agents, ...defaults } = DEFAULT_POLICY
    if (!raw) return defaults
    try {
      const parsed = StoredPolicySchema.safeParse({ ...defaults, ...JSON.parse(raw) })
      if (parsed.success) return parsed.data
    } catch {
      // Fall through to defaults.
    }
    this.core.log.warn('stored policy is invalid; using defaults')
    return defaults
  }

  private save(): void {
    this.core.db.setMeta(META_KEY, JSON.stringify(this.base))
  }

  get(): PolicyBundle {
    return {
      ...this.base,
      meeting: { ...this.base.meeting },
      rate: { ...this.base.rate },
      agents: this.core.db.listLevelOverrides(),
    }
  }

  /**
   * What one machine is told. Machines on 0.1 have no trust setting of their own to put a limit on the
   * office's, so to them the operator is always a peer.
   */
  forMachine(version: string, policy = this.get()): PolicyBundle {
    return isAtLeast(version, CHAT_VERSION) ? policy : { ...policy, operatorTrust: 'peer' }
  }

  /** Policy without the per-agent overrides (no database read). */
  get settings(): Readonly<StoredPolicy> {
    return this.base
  }

  get paused(): boolean {
    return this.base.paused
  }

  defaultLevel(): Level {
    return this.base.defaultLevel
  }

  private broadcast(): PolicyBundle {
    const policy = this.get()
    for (const conn of this.core.devices.values()) {
      conn.send({ t: 'policy', policy: this.forMachine(conn.info.version, policy) })
    }
    this.core.toUis({ t: 'policy', policy })
    return policy
  }

  patch(patch: PolicyPatch, actor = 'operator'): PolicyBundle {
    const next = StoredPolicySchema.safeParse({ ...this.base, ...patch, paused: this.base.paused })
    if (!next.success) throw new OfficematesError('bad_request', 'invalid policy')
    const before = this.base
    this.base = next.data
    this.save()
    this.core.audit(actor, 'policy.change', null, {
      before: stripPaused(before),
      after: stripPaused(this.base),
    })
    // Agent levels shown in the directory follow the default.
    if (patch.defaultLevel !== undefined && patch.defaultLevel !== before.defaultLevel) {
      for (const a of this.core.db.listAgents()) if (a.level === null) this.core.broadcastAgent(a)
    }
    return this.broadcast()
  }

  /**
   * Pause holds every message to agents (see Delivery.isHeld) and denies the risky actions still waiting
   * for the office: nothing that was pending can be allowed later by mistake, or by whoever else holds a
   * session. Resume sends what was held.
   */
  setPaused(paused: boolean, now: number, actor = 'operator'): PolicyBundle {
    if (this.base.paused === paused) return this.get()
    this.base = { ...this.base, paused }
    this.save()
    const denied = paused ? this.core.approvals.denyAllPending(now) : 0
    this.core.audit(
      actor,
      paused ? 'hub.pause' : 'hub.resume',
      null,
      paused ? { deniedApprovals: denied } : {},
    )
    this.core.toDevices({ t: 'control', action: paused ? 'pause' : 'resume' })
    const policy = this.broadcast()
    const deniedText = denied > 0 ? ` Denied ${denied} waiting approval${denied === 1 ? '' : 's'}.` : ''
    this.core.toast(
      'info',
      paused ? `All agents paused. Messages to them wait until you resume.${deniedText}` : 'Agents resumed.',
    )
    if (!paused) this.core.delivery.flushHeld()
    return policy
  }

  setAgentLevel(agentId: string, level: Level, actor = 'operator'): PolicyBundle {
    const agent = this.core.directory.liveAgent(agentId)
    this.core.db.setAgentLevel(agentId, level)
    this.core.audit(actor, 'policy.agent_level', agentId, { level, previous: agent.level })
    this.core.broadcastAgent({ ...agent, level })
    return this.broadcast()
  }
}

function stripPaused(p: StoredPolicy): Omit<StoredPolicy, 'paused'> {
  const { paused: _paused, ...rest } = p
  return rest
}
