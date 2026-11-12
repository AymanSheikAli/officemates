import { existsSync } from 'node:fs'
import { readJsonFile, writeJsonAtomic } from '../shared/config'
import type { Logger } from '../shared/log'
import {
  type AgentInfo,
  type AgentStatus,
  DEFAULT_POLICY,
  type HubInfo,
  LEVEL_RANK,
  type Level,
  type MachineInfo,
  type Meeting,
  MeetingSchema,
  type PolicyBundle,
} from '../shared/protocol'
import { isActiveMember } from './targets'

// The daemon's view of the hub: machines, agents, meetings and policy, from `welcome` plus push frames.
// Meetings are persisted (state/meetings.json) so messages redelivered after a restart still fan out to
// the right local members, including messages of meetings that ended while this machine was away.

const ENDED_RETAIN_MS = 7 * 24 * 60 * 60_000

export function minLevel(...levels: (Level | undefined)[]): Level {
  let best: Level = 'trusted'
  for (const l of levels) if (l && LEVEL_RANK[l] < LEVEL_RANK[best]) best = l
  return best
}

export class HubMirror {
  hub: HubInfo | undefined
  policy: PolicyBundle = DEFAULT_POLICY
  readonly machines = new Map<string, MachineInfo>()
  readonly agents = new Map<string, AgentInfo>()
  readonly meetings = new Map<string, Meeting>()
  private saveTimer: NodeJS.Timeout | undefined

  constructor(
    private readonly meetingsFile: string,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  load(): void {
    if (!existsSync(this.meetingsFile)) return
    try {
      const raw = readJsonFile(this.meetingsFile) as { meetings?: unknown[] }
      for (const m of raw.meetings ?? []) {
        const parsed = MeetingSchema.safeParse(m)
        if (parsed.success) this.meetings.set(parsed.data.meetingId, parsed.data)
      }
    } catch (e) {
      this.log.warn('meetings cache is unreadable', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  applyWelcome(w: {
    hub: HubInfo
    peers: MachineInfo[]
    agents: AgentInfo[]
    meetings: Meeting[]
    /** Every open meeting, when part of them follows the welcome in meeting.update frames. */
    openMeetings?: string[] | undefined
    policy: PolicyBundle
  }): void {
    this.hub = w.hub
    this.policy = w.policy
    this.machines.clear()
    for (const m of w.peers) this.machines.set(m.deviceId, m)
    this.agents.clear()
    for (const a of w.agents) this.agents.set(a.agentId, a)
    const open = new Set(w.openMeetings ?? w.meetings.map((m) => m.meetingId))
    for (const m of w.meetings) this.meetings.set(m.meetingId, m)
    // Meetings we knew as open but the hub no longer lists ended while we were away.
    for (const [id, m] of this.meetings) {
      if (m.status !== 'ended' && !open.has(id)) this.meetings.set(id, { ...m, status: 'ended' })
    }
    this.scheduleSave()
  }

  applyPeers(peers: readonly MachineInfo[]): void {
    this.machines.clear()
    for (const m of peers) this.machines.set(m.deviceId, m)
  }

  applyAgent(a: AgentInfo): void {
    this.agents.set(a.agentId, a)
  }

  applyAgentStatus(agentId: string, status: AgentStatus): void {
    const a = this.agents.get(agentId)
    if (a) this.agents.set(agentId, { ...a, status, online: status.state !== 'offline' })
  }

  applyMeeting(m: Meeting): void {
    this.meetings.set(m.meetingId, m)
    this.scheduleSave()
  }

  setPaused(paused: boolean): void {
    this.policy = { ...this.policy, paused }
  }

  handleOf(agentId: string): string | undefined {
    return this.agents.get(agentId)?.handle
  }

  /** Hub-side level for an agent before the local floor is applied. */
  hubLevel(agentId: string): Level {
    return this.agents.get(agentId)?.level ?? this.policy.agents[agentId] ?? this.policy.defaultLevel
  }

  meetingsOf(agentId: string): Meeting[] {
    return [...this.meetings.values()].filter((m) => m.status !== 'ended' && isActiveMember(m, agentId))
  }

  /**
   * Local members a meeting message is for (sender excluded). A live delivery arrives in order with the
   * hub's own membership updates, so current active membership is exact. A redelivery after a reconnect
   * may predate joins and leaves; it counts members around the send time, with a margin for clock skew.
   */
  roomRecipients(
    meetingId: string,
    localIds: ReadonlySet<string>,
    senderId: string | undefined,
    sentAt: number,
    redelivery: boolean,
  ): string[] | undefined {
    const m = this.meetings.get(meetingId)
    if (!m) return undefined
    const out: string[] = []
    for (const member of m.members) {
      if (member.kind !== 'agent' || member.id === senderId || !localIds.has(member.id)) continue
      if (!redelivery) {
        if (member.leftAt === undefined) out.push(member.id)
        continue
      }
      if (member.leftAt !== undefined && member.leftAt < sentAt - 60_000) continue
      if (member.joinedAt > sentAt + 60_000) continue
      out.push(member.id)
    }
    return out
  }

  onlineColleagues(selfId: string): AgentInfo[] {
    return [...this.agents.values()].filter((a) => a.online && a.agentId !== selfId)
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    this.save()
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      this.save()
    }, 200)
    this.saveTimer.unref()
  }

  private save(): void {
    const now = this.now()
    for (const [id, m] of this.meetings) {
      if (m.status === 'ended' && now - (m.endedAt ?? m.lastMessageAt) > ENDED_RETAIN_MS)
        this.meetings.delete(id)
    }
    try {
      writeJsonAtomic(this.meetingsFile, { version: 1, meetings: [...this.meetings.values()] })
    } catch (e) {
      this.log.warn('cannot write the meetings cache', { error: e instanceof Error ? e.message : String(e) })
    }
  }
}
