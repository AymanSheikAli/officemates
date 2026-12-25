import { describe, expect, it } from 'vitest'
import { TEAM_ROOM_ID, type UiMessage } from '../../src/shared/protocol'
import { countUnread, firstUnread, markAllRead, markRead } from '../../web/src/state/unread'

let seq = 0
function msg(over: Partial<UiMessage>): UiMessage {
  return {
    id: `m_${++seq}`,
    ts: 0,
    from: { kind: 'operator' },
    to: { kind: 'room', roomId: TEAM_ROOM_ID },
    type: 'chat',
    text: '',
    ...over,
  } as UiMessage
}
const from = (id: string) => ({ from: { kind: 'agent' as const, agentId: id, deviceId: 'd' } })
const a1 = msg(from('a'))
const b1 = msg(from('b'))
const me = msg({ recipients: [{ agentId: 'a', state: 'acked' }] })
const a2 = msg(from('a'))
const talk = msg({ ...from('a'), to: { kind: 'agent', agentId: 'b' } })
const room = msg({ ...from('a'), to: { kind: 'room', roomId: 'r_1' } })
const list = [a1, b1, me, a2, talk, room]

describe('unread', () => {
  it('counts what agents wrote to the person, never what the person wrote', () => {
    const u = countUnread(list, {})
    expect(u.team).toBe(3)
    expect(Object.fromEntries(u.byAgent)).toEqual({ a: 2, b: 1 })
    expect(u.talk).toBe(true)
    expect([...u.meetings]).toEqual(['r_1'])
  })

  it('counts a message read in the chat with one agent as read in the team chat too', () => {
    const marks = markRead(list, {}, { kind: 'agent', id: 'a' })
    expect(countUnread(list, marks).team).toBe(1)
    expect(firstUnread(list, marks, { kind: 'team' })).toBe(b1.id)
  })

  it('counts everything read in the team chat as read with each agent', () => {
    const marks = markRead(list, {}, { kind: 'team' })
    expect(countUnread(list, marks)).toMatchObject({ team: 0, talk: true })
    expect(firstUnread(list, marks, { kind: 'agent', id: 'a' })).toBeUndefined()
  })

  it('starts with nothing unread in a browser that is new here', () => {
    const u = countUnread(list, markAllRead(list))
    expect([u.team, u.talk, u.meetings.size]).toEqual([0, false, 0])
  })

  it('treats a mark that is no longer loaded as older than everything', () => {
    expect(countUnread(list, { team: 'm_gone' }).team).toBe(3)
  })

  it('returns the same marks when there is nothing new to mark', () => {
    const marks = markRead(list, {}, { kind: 'talk' })
    expect(markRead(list, marks, { kind: 'talk' })).toBe(marks)
  })
})
