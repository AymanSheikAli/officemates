import { describe, expect, it } from 'vitest'
import { TEAM_ROOM_ID, type UiMessage } from '../../src/shared/protocol'
import { belongsTo, chatKey, historyQuery, messagesOf } from '../../web/src/chat/views'

let seq = 0
function msg(over: Partial<UiMessage>): UiMessage {
  seq++
  return {
    id: `m_${String(seq).padStart(26, '0')}`,
    ts: seq,
    from: { kind: 'operator' },
    fromLabel: 'operator',
    to: { kind: 'room', roomId: TEAM_ROOM_ID },
    toLabel: 'team',
    type: 'chat',
    text: 'x',
    ...over,
  } as UiMessage
}

const toApi = msg({ recipients: [{ agentId: 'api', state: 'queued' }] })
const fromApi = msg({ from: { kind: 'agent', agentId: 'api', deviceId: 'd' }, type: 'answer' })
const old = msg({ to: { kind: 'agent', agentId: 'web' } })
const talk = msg({
  from: { kind: 'agent', agentId: 'api', deviceId: 'd' },
  to: { kind: 'agent', agentId: 'web' },
})
const meeting = msg({
  from: { kind: 'agent', agentId: 'api', deviceId: 'd' },
  to: { kind: 'room', roomId: 'r_1' },
  roomId: 'r_1',
  roomTopic: 'API',
})
const list = [toApi, fromApi, old, talk, meeting]
const ids = (v: Parameters<typeof belongsTo>[1]) => list.filter((m) => belongsTo(m, v)).map((m) => m.id)

describe('which chat a message belongs to', () => {
  it('puts everything between the person and the agents in the team chat, 0.1 messages included', () => {
    expect(ids({ kind: 'team' })).toEqual([toApi.id, fromApi.id, old.id])
  })

  it('shows one agent only what it got or wrote to the person', () => {
    expect(ids({ kind: 'agent', id: 'api' })).toEqual([toApi.id, fromApi.id])
    expect(ids({ kind: 'agent', id: 'web' })).toEqual([old.id])
  })

  it('keeps agent talk and meetings apart', () => {
    expect(ids({ kind: 'talk' })).toEqual([talk.id])
    expect(ids({ kind: 'meeting', id: 'r_1' })).toEqual([meeting.id])
  })

  it('joins loaded pages and live messages without doubling', () => {
    expect(messagesOf([toApi, fromApi], list, { kind: 'agent', id: 'api' }).map((m) => m.id)).toEqual([
      toApi.id,
      fromApi.id,
    ])
    const before = msg({ id: 'm_00000000000000000000000000' })
    expect(messagesOf([before], [toApi], { kind: 'team' }).map((m) => m.id)).toEqual([before.id, toApi.id])
  })

  it('names chats for storage and for the hub', () => {
    expect(chatKey({ kind: 'agent', id: 'x' })).toBe('agent:x')
    expect(historyQuery({ kind: 'meeting', id: 'r' })).toEqual({ view: 'meeting', id: 'r' })
    expect(historyQuery({ kind: 'team' })).toEqual({ view: 'team' })
  })
})
