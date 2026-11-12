import { describe, expect, it } from 'vitest'
import type {
  AgentInfo,
  Approval,
  HubToUiFrame,
  MachineInfo,
  Meeting,
  UiMessage,
} from '../../src/shared/protocol'
import { DEFAULT_POLICY, HubToUiFrameSchema } from '../../src/shared/protocol'
import { applyFrame, initialState, MESSAGES_MAX, type OfficeState } from '../../web/src/state/reducer'
import {
  activeAgentMembers,
  approvedMachines,
  counters,
  isDozing,
  isPresent,
  liveMeetings,
  meetingMessages,
  pendingApprovalFor,
  pendingApprovals,
} from '../../web/src/state/selectors'
import { Store } from '../../web/src/state/store'

const B32 = '0123456789abcdefghjkmnpqrstvwxyz'
let n = 0
const id = (prefix: string, len: number) => {
  n++
  let s = ''
  let x = n * 7919
  for (let i = 0; i < len; i++) {
    s += B32[(x + i * 13) % 32]
    x = Math.floor(x / 3) + 17
  }
  return `${prefix}${s}`
}
const T0 = Date.UTC(2026, 10, 12, 10, 0, 0)
const KEY = 'A'.repeat(43)
const SIG = 'B'.repeat(86)

function machine(name: string, extra: Partial<MachineInfo> = {}): MachineInfo {
  return {
    deviceId: id('d_', 16),
    name,
    hostname: `${name}.local`,
    platform: 'darwin',
    publicKey: KEY,
    fingerprint: 'abcd-efgh-ijkl-mnop',
    status: 'approved',
    online: true,
    version: '0.1.0',
    createdAt: T0,
    lastSeenAt: T0,
    ...extra,
  }
}

function agent(name: string, m: MachineInfo, seat: number, extra: Partial<AgentInfo> = {}): AgentInfo {
  return {
    agentId: id('a_', 16),
    name,
    vendor: 'claude-code',
    mode: 'interactive',
    capabilities: { tools: true },
    deviceId: m.deviceId,
    handle: `${name}@${m.name}`,
    online: true,
    status: { state: 'working', activity: { kind: 'edit', label: 'a.ts' }, since: T0 },
    seat,
    level: 'collaborate',
    lastSeenAt: T0,
    ...extra,
  }
}

function msg(from: AgentInfo, text: string, to: UiMessage['to'], extra: Partial<UiMessage> = {}): UiMessage {
  return {
    v: 1,
    id: id('m_', 26),
    ts: T0 + n,
    from: { kind: 'agent', agentId: from.agentId, deviceId: from.deviceId },
    to,
    type: 'chat',
    text,
    sig: SIG,
    fromLabel: from.handle,
    toLabel: 'x',
    ...extra,
  }
}

function meeting(host: AgentInfo, others: AgentInfo[], extra: Partial<Meeting> = {}): Meeting {
  return {
    meetingId: id('r_', 26),
    topic: 'Orders API',
    createdBy: { kind: 'agent', agentId: host.agentId, deviceId: host.deviceId },
    createdAt: T0,
    status: 'active',
    members: [host, ...others].map((a) => ({ kind: 'agent' as const, id: a.agentId, joinedAt: T0 })),
    turns: 0,
    maxTurns: 40,
    deadline: T0 + 1_800_000,
    lastMessageAt: T0,
    ...extra,
  }
}

function approval(a: AgentInfo, extra: Partial<Approval> = {}): Approval {
  return {
    approvalId: id('p_', 26),
    agentId: a.agentId,
    deviceId: a.deviceId,
    kind: 'blocking',
    tool: 'Bash',
    summary: 'Run a migration',
    detail: 'ALTER TABLE orders ADD COLUMN currency char(3)',
    reasons: ['schema change'],
    status: 'pending',
    createdAt: T0,
    expiresAt: T0 + 300_000,
    ...extra,
  }
}

function snapshot(parts: Partial<Extract<HubToUiFrame, { t: 'snapshot' }>> = {}): HubToUiFrame {
  return {
    t: 'snapshot',
    hub: { id: 'h_test', name: 'test hub', publicKey: KEY, version: '0.1.0' },
    machines: [],
    agents: [],
    meetings: [],
    approvals: [],
    messages: [],
    artifacts: [],
    policy: DEFAULT_POLICY,
    stats: { machinesOnline: 0, agentsOnline: 0, activeMeetings: 0, messagesToday: 0, tokensToday: 0 },
    demo: false,
    ...parts,
  }
}

const apply = (s: OfficeState, ...frames: HubToUiFrame[]) =>
  frames.reduce((acc, f) => applyFrame(acc, HubToUiFrameSchema.parse(f), T0), s)

describe('store reducer', () => {
  it('applies a snapshot and marks the state ready', () => {
    const m = machine('macbook-pro')
    const a = agent('frontend', m, 0)
    const s = apply(initialState(), snapshot({ machines: [m], agents: [a], demo: true }))
    expect(s.ready).toBe(true)
    expect(s.demo).toBe(true)
    expect(s.hub?.name).toBe('test hub')
    expect(s.agents.get(a.agentId)?.name).toBe('frontend')
    expect(s.epoch).toBe(1)
    expect(counters(s)).toMatchObject({ machinesOnline: 1, agentsOnline: 1 })
  })

  it('updates agents, statuses and machines immutably', () => {
    const m = machine('a')
    const a = agent('x', m, 0)
    const s1 = apply(initialState(), snapshot({ machines: [m], agents: [a] }))
    const s2 = apply(s1, { t: 'agent.status', agentId: a.agentId, status: { state: 'idle', since: T0 + 5 } })
    expect(s2).not.toBe(s1)
    expect(s1.agents.get(a.agentId)?.status.state).toBe('working')
    expect(s2.agents.get(a.agentId)?.status.state).toBe('idle')
    const s3 = apply(s2, {
      t: 'agent.status',
      agentId: a.agentId,
      status: { state: 'offline', since: T0 + 9 },
    })
    expect(s3.agents.get(a.agentId)?.online).toBe(false)
    expect(isPresent(s3, s3.agents.get(a.agentId) as AgentInfo)).toBe(false)
    const s4 = apply(s3, { t: 'machine.update', machine: { ...m, online: false } })
    expect(s4.machines.get(m.deviceId)?.online).toBe(false)
  })

  it('ignores status frames for unknown agents', () => {
    const s1 = apply(initialState(), snapshot())
    const s2 = apply(s1, {
      t: 'agent.status',
      agentId: 'a_0000000000000000',
      status: { state: 'idle', since: T0 },
    })
    expect(s2).toBe(s1)
  })

  it('deduplicates messages and caps the transcript', () => {
    const m = machine('a')
    const a = agent('x', m, 0)
    const b = agent('y', m, 1)
    let s = apply(initialState(), snapshot({ machines: [m], agents: [a, b] }))
    const one = msg(a, 'hi', { kind: 'agent', agentId: b.agentId })
    s = apply(s, { t: 'message', message: one }, { t: 'message', message: one })
    expect(s.messages).toHaveLength(1)
    for (let i = 0; i < MESSAGES_MAX + 20; i++)
      s = applyFrame(s, { t: 'message', message: msg(a, `m${i}`, { kind: 'agent', agentId: b.agentId }) }, T0)
    expect(s.messages).toHaveLength(MESSAGES_MAX)
    expect(s.messageIds.size).toBe(MESSAGES_MAX)
    expect(s.messages[s.messages.length - 1]?.text).toBe(`m${MESSAGES_MAX + 19}`)
  })

  it('tracks meetings, approvals, artifacts, policy, stats and toasts', () => {
    const m = machine('a')
    const a = agent('x', m, 0)
    const b = agent('y', m, 1)
    const mt = meeting(a, [b])
    let s = apply(initialState(), snapshot({ machines: [m], agents: [a, b] }))
    s = apply(s, { t: 'meeting.update', meeting: mt })
    expect(liveMeetings(s).map((x) => x.topic)).toEqual(['Orders API'])
    expect(activeAgentMembers(mt)).toEqual([a.agentId, b.agentId])
    s = apply(s, {
      t: 'message',
      message: msg(a, 'in the room', { kind: 'room', roomId: mt.meetingId }, { roomTopic: mt.topic }),
    })
    expect(meetingMessages(s, mt.meetingId)).toHaveLength(1)
    s = apply(s, {
      t: 'meeting.update',
      meeting: { ...mt, status: 'ended', endedAt: T0 + 60_000, endReason: 'ended' },
    })
    expect(liveMeetings(s)).toHaveLength(0)
    const ap = approval(b)
    s = apply(s, { t: 'approval.update', approval: ap })
    expect(pendingApprovalFor(s, b.agentId)?.approvalId).toBe(ap.approvalId)
    s = apply(s, {
      t: 'approval.update',
      approval: { ...ap, status: 'allowed', decidedAt: T0 + 5, decidedBy: 'o_0000000000000000' },
    })
    expect(pendingApprovals(s)).toHaveLength(0)
    const art = {
      name: 'spec.yaml',
      version: 2,
      mime: 'application/yaml',
      size: 10,
      sha256: 'a'.repeat(64),
      by: { kind: 'agent' as const, agentId: a.agentId, deviceId: a.deviceId },
      createdAt: T0,
    }
    s = apply(s, { t: 'artifact.update', artifact: art }, { t: 'artifact.update', artifact: art })
    expect(s.artifacts).toHaveLength(1)
    s = apply(s, { t: 'policy', policy: { ...DEFAULT_POLICY, paused: true } })
    expect(s.policy?.paused).toBe(true)
    s = apply(s, {
      t: 'stats',
      stats: { machinesOnline: 1, agentsOnline: 2, activeMeetings: 0, messagesToday: 7, tokensToday: 9 },
    })
    expect(counters(s).messagesToday).toBe(7)
    s = apply(s, { t: 'toast', level: 'warn', text: 'careful' })
    expect(s.toasts.map((x) => x.text)).toEqual(['careful'])
  })

  it('resyncs everything on a reconnect snapshot', () => {
    const m = machine('a')
    const a = agent('x', m, 0)
    let s = apply(initialState(), snapshot({ machines: [m], agents: [a] }))
    s = apply(s, { t: 'message', message: msg(a, 'old', { kind: 'agent', agentId: a.agentId }) })
    s = apply(s, snapshot({ machines: [m], agents: [] }))
    expect(s.agents.size).toBe(0)
    expect(s.messages).toHaveLength(0)
    expect(s.epoch).toBe(2)
  })

  it('orders approved machines by pairing time and dozes idle agents after two minutes', () => {
    const late = machine('late', { createdAt: T0 + 10 })
    const early = machine('early', { createdAt: T0 - 10 })
    const pending = machine('new', { status: 'pending' })
    const s = apply(initialState(), snapshot({ machines: [late, pending, early] }))
    expect(approvedMachines(s).map((x) => x.name)).toEqual(['early', 'late'])
    const a = agent('x', early, 0, { status: { state: 'idle', since: T0 } })
    expect(isDozing(a, T0 + 119_000)).toBe(false)
    expect(isDozing(a, T0 + 120_000)).toBe(true)
  })

  it('notifies listeners with the frame and its scene time', () => {
    const store = new Store()
    const seen: string[] = []
    store.subscribe((_s, ev) => {
      if (ev) seen.push(`${ev.frame.t}@${ev.at}`)
    })
    store.apply(HubToUiFrameSchema.parse(snapshot()), 1.5, T0)
    store.apply({ t: 'toast', level: 'info', text: 'x' }, 2, T0)
    expect(seen).toEqual(['snapshot@1.5', 'toast@2'])
  })
})
