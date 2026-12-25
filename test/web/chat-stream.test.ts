import { describe, expect, it } from 'vitest'
import {
  type AgentInfo,
  type Approval,
  type MachineInfo,
  type Meeting,
  TEAM_ROOM_ID,
  type UiMessage,
} from '../../src/shared/protocol'
import { describeActivity, describeAgent, nameList } from '../../web/src/chat/activity'
import { buildStream, openQuestions, type Row, type StreamInput } from '../../web/src/chat/stream'
import { WAKE_MS, type WaitingInput, waitingFor } from '../../web/src/chat/waiting'

const T0 = new Date(2026, 11, 25, 9, 0, 0).getTime()
const MIN = 60_000

let seq = 0
function msg(at: number, over: Partial<UiMessage>): UiMessage {
  return {
    id: `m_${String(++seq).padStart(26, '0')}`,
    ts: T0 + at,
    from: { kind: 'operator' },
    fromLabel: 'operator',
    to: { kind: 'room', roomId: TEAM_ROOM_ID },
    toLabel: 'team',
    type: 'chat',
    text: 'x',
    ...over,
  } as UiMessage
}
const agentFrom = (id: string) => ({ kind: 'agent' as const, agentId: id, deviceId: 'd' })
const mine = (at: number, ids: string[], state: 'queued' | 'delivered' | 'acked' = 'acked', over = {}) =>
  msg(at, { recipients: ids.map((agentId) => ({ agentId, state })), ...over })
const from = (at: number, id: string, over: Partial<UiMessage> = {}) =>
  msg(at, { from: agentFrom(id), fromLabel: id, type: 'answer', ...over })
const talk = (at: number, a: string, b: string) =>
  msg(at, { from: agentFrom(a), to: { kind: 'agent', agentId: b } })

function stream(live: UiMessage[], over: Partial<StreamInput> = {}): Row[] {
  return buildStream({
    view: { kind: 'team' },
    older: [],
    live,
    approvals: [],
    meetings: [],
    complete: true,
    ...over,
  })
}
const shape = (rows: Row[]) =>
  rows.map((r) => (r.kind === 'message' ? (r.quote ? 'quote' : r.head ? 'head' : 'more') : r.kind))

describe('buildStream', () => {
  it('groups what one sender writes in a row, and starts over after a pause', () => {
    const rows = stream([from(0, 'api'), from(MIN, 'api'), from(20 * MIN, 'api'), from(21 * MIN, 'web')])
    expect(shape(rows)).toEqual(['day', 'head', 'more', 'head', 'head'])
  })

  it('does not group messages of the person that went to different agents', () => {
    expect(shape(stream([mine(0, ['api']), mine(1, ['api']), mine(2, ['web'])]))).toEqual([
      'day',
      'head',
      'more',
      'head',
    ])
  })

  it('quotes only when it is not clear what an answer is about', () => {
    const first = mine(0, ['api', 'web'])
    const a = from(1, 'api', { replyTo: first.id })
    const b = from(2, 'web', { replyTo: first.id })
    expect(shape(stream([first, a, b]))).toEqual(['day', 'head', 'head', 'head'])
    const second = mine(3, ['api'])
    const late = from(4, 'web', { replyTo: first.id })
    const rows = stream([first, a, second, late])
    expect(shape(rows)).toEqual(['day', 'head', 'head', 'head', 'quote'])
  })

  it('sums up what agents told each other in one line between two messages', () => {
    const rows = stream([mine(0, ['api']), talk(1, 'api', 'web'), talk(2, 'web', 'api'), from(3, 'api')])
    expect(shape(rows)).toEqual(['day', 'head', 'talk', 'head'])
    expect(rows[2]).toMatchObject({ count: 2, agents: ['api', 'web'] })
  })

  it('starts the day above what agents told each other, too', () => {
    const live = [talk(0, 'api', 'web'), mine(1, ['api'])]
    expect(shape(stream(live, { complete: true }))).toEqual(['day', 'talk', 'head'])
  })

  it('puts decisions and meetings where they happened', () => {
    const approval = { approvalId: 'p', agentId: 'api', status: 'allowed', decidedAt: T0 + 5 } as Approval
    const meeting = { meetingId: 'r', status: 'ended', createdAt: T0 + 6, endedAt: T0 + 99 } as Meeting
    const live = [mine(0, ['api']), from(10, 'api')]
    expect(shape(stream(live, { approvals: [approval], meetings: [meeting] }))).toEqual([
      'day',
      'head',
      'approval',
      'meeting',
      'head',
      'meeting',
    ])
  })

  it('leaves out what happened before the oldest message while there is more to load', () => {
    const approval = { approvalId: 'p', agentId: 'api', status: 'denied', decidedAt: T0 - 5 } as Approval
    expect(shape(stream([mine(0, ['api'])], { approvals: [approval], complete: false }))).toEqual([
      'day',
      'head',
    ])
  })

  it('marks where the new messages start and where a day starts', () => {
    const a = from(0, 'api')
    const b = from(24 * 60 * MIN, 'api')
    expect(shape(stream([a, b], { firstUnread: b.id }))).toEqual(['day', 'head', 'day', 'new', 'head'])
  })

  it('is not confused by a sender whose clock is behind', () => {
    const rows = stream([from(24 * 60 * MIN, 'api'), from(0, 'web')])
    expect(shape(rows)).toEqual(['day', 'head', 'head'])
  })
})

describe('openQuestions', () => {
  const agents = new Map([['api', {} as AgentInfo]])
  const ask = from(0, 'api', { type: 'ask' })

  it('is open until the person answers it or writes to that agent', () => {
    expect(openQuestions([ask], agents, T0 + 1)).toEqual([ask])
    expect(openQuestions([ask, mine(1, ['web'])], agents, T0 + 1)).toEqual([ask])
    expect(openQuestions([ask, mine(1, ['web'], 'acked', { replyTo: ask.id })], agents, T0 + 1)).toEqual([])
    expect(openQuestions([ask, mine(1, ['api'])], agents, T0 + 1)).toEqual([])
  })

  it('forgets one after a day, and one of an agent that is gone', () => {
    expect(openQuestions([ask], agents, T0 + 25 * 60 * MIN)).toEqual([])
    expect(openQuestions([ask], new Map(), T0 + 1)).toEqual([])
  })
})

describe('waitingFor', () => {
  const agent = (over: Partial<AgentInfo> = {}): AgentInfo =>
    ({
      agentId: 'api',
      deviceId: 'd',
      name: 'api',
      online: true,
      status: { state: 'idle', since: T0 },
      ...over,
    }) as AgentInfo
  const machine = { deviceId: 'd', name: 'server', version: '0.2.0', platform: 'linux' } as MachineInfo
  const wait = (messages: UiMessage[], a: AgentInfo, over: Partial<WaitingInput> = {}) =>
    waitingFor({
      view: { kind: 'team' },
      messages,
      agents: new Map([['api', a]]),
      machines: new Map([['d', machine]]),
      needsApproval: () => false,
      now: T0 + 60_000,
      ...over,
    }).map((w) => [w.state, w.text])

  it('says what the agent does with the message', () => {
    const working = agent({
      status: { state: 'working', since: T0, activity: { kind: 'read', label: 'src/orders.ts' } },
    })
    expect(wait([mine(0, ['api'])], working)).toEqual([['working', 'is working: reading orders.ts']])
  })

  it('stops as soon as the agent has written', () => {
    expect(wait([mine(0, ['api']), from(1, 'api')], agent())).toEqual([])
  })

  it('tells how to wake a session that did not notice, but not at once', () => {
    const list = [mine(0, ['api'], 'delivered')]
    expect(wait(list, agent(), { now: T0 + WAKE_MS - 1 })).toEqual([])
    expect(wait(list, agent())[0]?.[1]).toBe(
      'has not picked this up. Type anything in its window on server to wake it',
    )
    expect(
      wait(list, agent(), { machines: new Map([['d', { ...machine, platform: 'mcp' }]]) })[0]?.[1],
    ).toContain('only while it is listening')
  })

  it('names the reason when there will be no answer for now', () => {
    expect(wait([mine(0, ['api'], 'queued')], agent({ online: false }))[0]?.[0]).toBe('offline')
    expect(
      wait([mine(0, ['api'])], agent({ status: { state: 'idle', since: T0, note: 'rate limit' } })),
    ).toEqual([['stopped', 'stopped: rate limit']])
    expect(
      wait([mine(0, ['api'], 'delivered')], agent(), {
        machines: new Map([['d', { ...machine, version: '0.1.0' }]]),
      })[0],
    ).toEqual(['old', 'gets your messages but cannot answer here: server runs Officemates 0.1.0'])
    expect(wait([mine(0, ['api'])], agent(), { needsApproval: () => true })[0]?.[0]).toBe('approval')
  })

  it('shows only that agent in the chat with one agent', () => {
    expect(wait([mine(0, ['api'])], agent(), { view: { kind: 'agent', id: 'web' } })).toEqual([])
  })
})

describe('wording', () => {
  it('describes an activity without tool names or long paths', () => {
    expect(describeActivity({ kind: 'bash', label: 'npm test' })).toBe('Running npm test')
    expect(describeActivity({ kind: 'message', label: 'asking the operator' })).toBe('Asking you')
    expect(describeActivity({ kind: 'edit', label: '/srv/app/src/a.ts' })).toBe('Editing a.ts')
    expect(describeActivity({ kind: 'web', label: 'docs.stripe.com' })).toBe('Reading docs.stripe.com')
    expect(describeActivity({ kind: 'web', label: 'zod strict objects' })).toBe(
      'Searching the web for zod strict objects',
    )
    expect(describeActivity({ kind: 'bash', label: '' })).toBe('Running a command')
  })

  it('puts an approval before everything else', () => {
    const a = { online: true, status: { state: 'working', since: 0 } } as AgentInfo
    expect(describeAgent(a, true)).toBe('Needs your approval')
    expect(describeAgent({ ...a, online: false }, true)).toBe('Offline')
  })

  it('lists names like a sentence', () => {
    expect(nameList([])).toBe('')
    expect(nameList(['a'])).toBe('a')
    expect(nameList(['a', 'b', 'c'])).toBe('a, b and c')
    expect(nameList(['a', 'b', 'c', 'd', 'e', 'f'])).toBe('a, b, c and 3 more')
  })
})
