import { describe, expect, it } from 'vitest'
import { resolveMeeting, resolveTarget, type TargetContext } from '../../src/daemon/targets'
import { isOperatorName } from '../../src/shared/operator-name'
import type { AgentInfo, Meeting } from '../../src/shared/protocol'

function agent(id: string, name: string, machine: string, online = true): AgentInfo {
  return {
    agentId: id,
    name,
    handle: `${name}@${machine}`,
    vendor: 'claude-code',
    mode: 'interactive',
    capabilities: { tools: true },
    deviceId: 'd_0123456789abcdef',
    online,
    status: { state: online ? 'idle' : 'offline', since: 0 },
    seat: 0,
    level: 'collaborate',
    lastSeenAt: 0,
  }
}

function meeting(
  id: string,
  topic: string,
  members: string[],
  status: Meeting['status'] = 'active',
): Meeting {
  return {
    meetingId: id,
    topic,
    createdBy: { kind: 'system' },
    createdAt: 0,
    status,
    members: members.map((m) => ({ kind: 'agent' as const, id: m, joinedAt: 0 })),
    turns: 0,
    maxTurns: 40,
    deadline: 0,
    lastMessageAt: 0,
  }
}

const ME = 'a_0000000000000000'
const FE = 'a_1111111111111111'
const FE2 = 'a_2222222222222222'
const DB = 'a_3333333333333333'
const R1 = `r_${'1'.repeat(26)}`
const R2 = `r_${'2'.repeat(26)}`
const R3 = `r_${'3'.repeat(26)}`

const ctx: TargetContext = {
  selfId: ME,
  agents: [
    agent(ME, 'backend', 'server'),
    agent(FE, 'frontend', 'mac'),
    agent(FE2, 'frontend', 'laptop', false),
    agent(DB, 'db', 'server', false),
  ],
  meetings: [
    meeting(R1, 'Orders API', [ME, FE]),
    meeting(R2, 'Billing', [FE]),
    meeting(R3, 'Old sync', [ME], 'ended'),
  ],
}

describe('target resolution', () => {
  it('resolves ids, handles and unique online names', () => {
    expect(resolveTarget(FE, ctx)).toMatchObject({ kind: 'agent', agent: { agentId: FE } })
    expect(resolveTarget('frontend@laptop', ctx)).toMatchObject({ kind: 'agent', agent: { agentId: FE2 } })
    expect(resolveTarget('@Frontend@MAC', ctx)).toMatchObject({ kind: 'agent', agent: { agentId: FE } })
    expect(resolveTarget('frontend', ctx)).toMatchObject({ kind: 'agent', agent: { agentId: FE } })
  })

  it('falls back to a unique offline name (the message waits for them)', () => {
    expect(resolveTarget('db', ctx)).toMatchObject({ kind: 'agent', agent: { agentId: DB } })
  })

  it('resolves meetings by id or by topic among my meetings', () => {
    expect(resolveTarget(R1, ctx)).toMatchObject({ kind: 'room', meeting: { meetingId: R1 } })
    expect(resolveTarget('orders api', ctx)).toMatchObject({ kind: 'room', meeting: { meetingId: R1 } })
    const billing = resolveTarget('Billing', ctx)
    expect('error' in billing && billing.error).toContain('No colleague or meeting called Billing')
    const ended = resolveTarget(R3, ctx)
    expect('error' in ended && ended.error).toContain('has ended')
  })

  it('lists candidates when a name is ambiguous among online colleagues', () => {
    const c: TargetContext = {
      ...ctx,
      agents: [...ctx.agents, agent('a_4444444444444444', 'frontend', 'ci')],
    }
    const r = resolveTarget('frontend', c)
    expect('error' in r && r.error).toBe(
      'Several colleagues are called frontend: frontend@mac, frontend@ci. Use name@machine.',
    )
  })

  it('refuses yourself and unknown targets with a helpful list', () => {
    const me = resolveTarget('backend@server', ctx)
    expect('error' in me && me.error).toBe('That is you.')
    const unknown = resolveTarget('nobody', ctx)
    expect('error' in unknown && unknown.error).toContain('Online colleagues: frontend@mac.')
    const empty = resolveTarget('  ', ctx)
    expect('error' in empty).toBe(true)
  })

  it('knows the operator by the names a model may use', () => {
    for (const name of ['operator', '@operator', ' Human ', 'user', 'team', 'operator (hub)'])
      expect(isOperatorName(name)).toBe(true)
    expect(isOperatorName('frontend')).toBe(false)
  })

  it('finds meetings for meeting actions, including ones I have not joined', () => {
    expect(resolveMeeting('Billing', ctx, { includeNotJoined: true })).toMatchObject({
      meeting: { meetingId: R2 },
    })
    expect('error' in resolveMeeting('Billing', ctx, { includeNotJoined: false })).toBe(true)
    expect(resolveMeeting(R3, ctx, { includeNotJoined: false })).toMatchObject({ meeting: { meetingId: R3 } })
    expect('error' in resolveMeeting('Old sync', ctx, { includeNotJoined: true })).toBe(true)
  })
})
