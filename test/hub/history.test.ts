import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HubDb } from '../../src/hub/db'
import { AGENT_PAGE_SQL, TALK_PAGE_SQL } from '../../src/hub/db-history'
import { newMessageId, newRoomId } from '../../src/shared/ids'
import { type Envelope, type HistoryPage, HistoryPageSchema, TEAM_ROOM_ID } from '../../src/shared/protocol'
import { api, login, startTestHub, TestDevice, type TestHub } from './helpers'

// The chats page by page (GET /api/messages), and what a browser starts with.

let hub: TestHub | undefined
const devices: TestDevice[] = []

afterEach(async () => {
  for (const d of devices.splice(0)) await d.disconnect()
  await hub?.stop()
  hub = undefined
})

const TEAM = { kind: 'room' as const, roomId: TEAM_ROOM_ID }

async function office() {
  const h = await startTestHub()
  hub = h
  const mac = await TestDevice.online(h, 'mac')
  const db = await TestDevice.online(h, 'db')
  devices.push(mac, db)
  const web = await mac.addAgent('web')
  const backend = await db.addAgent('api')
  const cookie = await login(h)
  const page = async (query: string): Promise<HistoryPage> => {
    const res = await api(h, `/api/messages?${query}`, { cookie })
    expect(res.status, res.text).toBe(200)
    return HistoryPageSchema.parse(res.body)
  }
  const say = (text: string, ...to: { agentId: string }[]) =>
    h.core.messaging.operatorSay(TEAM, text, Date.now(), { recipients: to.map((a) => a.agentId) }).envelope.id
  return { h, mac, db, web, api: backend, cookie, page, say }
}

const texts = (p: HistoryPage) => p.messages.map((m) => m.text)

describe('GET /api/messages', () => {
  it('shows each chat with its own messages, oldest first', async () => {
    const o = await office()
    const toBoth = o.say('to both', o.web, o.api)
    o.say('to web', o.web)
    await o.db.say(o.api.agentId, TEAM, 'from api', 'answer', { replyTo: toBoth })
    await o.mac.say(o.web.agentId, { kind: 'agent', agentId: o.api.agentId }, 'between agents')
    const { meeting } = await o.mac.request<{ meeting: { meetingId: string } }>({
      t: 'meeting.start',
      by: o.web.agentId,
      topic: 'Plan',
      invite: [o.api.agentId],
    })
    await o.mac.say(o.web.agentId, { kind: 'room', roomId: meeting.meetingId }, 'in the meeting')

    const team = await o.page('view=team')
    expect(texts(team)).toEqual(['to both', 'to web', 'from api'])
    expect(team.more).toBe(false)
    expect(team.messages[0]).toMatchObject({
      toLabel: 'web@mac, api@db',
      recipients: [
        { agentId: o.web.agentId, state: 'delivered' },
        { agentId: o.api.agentId, state: 'delivered' },
      ],
    })
    expect(texts(await o.page(`view=agent&id=${o.api.agentId}`))).toEqual(['to both', 'from api'])
    expect(texts(await o.page(`view=agent&id=${o.web.agentId}`))).toEqual(['to both', 'to web'])
    expect(texts(await o.page('view=talk'))).toEqual(['between agents'])
    const inMeeting = await o.page(`view=meeting&id=${meeting.meetingId}`)
    expect(texts(inMeeting).slice(1)).toEqual(['in the meeting'])
    expect(inMeeting.messages[0]).toMatchObject({ type: 'system', roomTopic: 'Plan' })
  })

  it('walks back page by page without gaps or repeats, messages of the same millisecond included', async () => {
    const o = await office()
    const now = Date.now()
    const send = (i: number) =>
      o.h.core.messaging.operatorSay(TEAM, `m${i}`, now + Math.floor(i / 7), { recipients: [o.api.agentId] })
    for (let i = 0; i < 40; i++) {
      send(i)
      if (i % 5 === 0) await o.db.say(o.api.agentId, TEAM, `reply ${i}`)
      if (i % 9 === 0)
        await o.mac.say(o.web.agentId, { kind: 'agent', agentId: o.api.agentId }, `t${i} ${i * 7}`)
    }
    for (const [query, count] of [
      ['view=team', 48],
      [`view=agent&id=${o.api.agentId}`, 48],
      ['view=talk', 5],
    ] as const) {
      const whole = await o.page(`${query}&limit=100`)
      expect(whole.messages).toHaveLength(count)
      const walked: string[] = []
      let before = ''
      for (;;) {
        const p = await o.page(`${query}&limit=7${before}`)
        walked.unshift(...p.messages.map((m) => m.id))
        if (!p.more) break
        before = `&before=${p.messages[0]?.id}`
      }
      expect(walked).toEqual(whole.messages.map((m) => m.id))
    }
    expect((await o.page('view=team')).messages).toHaveLength(48)
  })

  it('keeps the chat with an agent that was forgotten', async () => {
    const o = await office()
    o.say('bye', o.api)
    await o.db.request({ t: 'agent.remove', agentId: o.api.agentId })
    o.h.core.directory.forgetOffline(o.api.agentId, Date.now())
    const { messages } = await o.page(`view=agent&id=${o.api.agentId}`)
    expect(messages).toMatchObject([{ text: 'bye', toLabel: o.api.agentId }])
  })

  it('needs an operator session and a sensible question', async () => {
    const o = await office()
    expect((await api(o.h, '/api/messages?view=team')).status).toBe(401)
    const ask = async (query: string) => {
      const res = await api<{ error: { message: string } }>(o.h, `/api/messages?${query}`, {
        cookie: o.cookie,
      })
      return [res.status, res.body.error?.message]
    }
    expect(await ask('')).toEqual([400, 'view must be one of team, agent, talk, meeting'])
    expect(await ask('view=agent')).toEqual([400, 'id must name the agent or the meeting'])
    expect(await ask('view=team&limit=101')).toEqual([400, 'limit must be a number from 1 to 100'])
    expect(await ask('view=team&limit=')).toEqual([400, 'limit must be a number from 1 to 100'])
    expect(await ask('view=team&before=x')).toEqual([400, 'before must be a message id'])
    expect(await ask(`view=meeting&id=${newRoomId()}`)).toEqual([404, 'unknown meeting'])
    expect(await ask(`view=meeting&id=${TEAM_ROOM_ID}`)).toEqual([404, 'unknown meeting'])
    // Deleted for its age: there is nothing older either.
    expect(await o.page(`view=team&before=${newMessageId()}`)).toEqual({ messages: [], more: false })
  })
})

describe('the snapshot', () => {
  it('has the newest messages of the office and always the newest of the team chat, once each', async () => {
    const o = await office()
    const now = Date.now() - 60_000
    for (let i = 0; i < 120; i++) {
      o.h.core.messaging.operatorSay(TEAM, `team ${i}`, now + i, { recipients: [o.api.agentId] })
    }
    const room = o.h.core.meetings.startByOperator('Busy', undefined, [o.web.agentId], now + 200)
    for (let i = 0; i < 250; i++) {
      o.h.core.messaging.operatorSay({ kind: 'room', roomId: room.meetingId }, `busy ${i}`, now + 201 + i)
    }
    const messages = o.h.core.history.recent()
    expect(messages.filter((m) => m.text.startsWith('busy'))).toHaveLength(200)
    const team = messages.filter((m) => m.text.startsWith('team'))
    expect([team.length, team[0]?.text, team.at(-1)?.text]).toEqual([100, 'team 20', 'team 119'])
    expect(new Set(messages.map((m) => m.id)).size).toBe(messages.length)
    expect(messages.map((m) => m.ts)).toEqual(messages.map((m) => m.ts).sort((a, b) => a - b))
  })
})

describe('storage', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const dataDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'om-history-'))
    dirs.push(dir)
    return dir
  }

  it('reads every chat through an index, whatever else is stored', () => {
    const db = HubDb.open(dataDir(), { create: true })
    const plan = (sql: string) =>
      db
        .all(`EXPLAIN QUERY PLAN ${sql}`)
        .map((r) => String(r.detail))
        .join('\n')
    const agent = plan(AGENT_PAGE_SQL)
    expect(agent).toMatch(/SEARCH d USING INDEX deliveries_team \(agent_id=\? AND team_at/)
    expect(agent).toContain('USING INDEX messages_team_from (from_agent=? AND received_at<?)')
    const talk = plan(TALK_PAGE_SQL)
    expect(talk).toContain('INDEX messages_room (room_id=? AND received_at<?)')
    for (const p of [agent, talk]) expect(p).not.toMatch(/SCAN (m|d|p|x|messages|deliveries)\b/)
    db.close()
  })

  it("moves the operator's direct messages of 0.1 into the team chat", () => {
    const dir = dataDir()
    let db = HubDb.open(dir, { create: true })
    const agentId = 'a_0000000000000001'
    const operatorId = 'o_0000000000000001'
    const roomId = newRoomId()
    const now = Date.now()
    // As a 0.1 hub left it: one room per agent, and deliveries without the team mark.
    db.run(
      `INSERT INTO rooms (id, kind, dm_key, created_by_json, created_at, status, max_turns, deadline, last_message_at)
       VALUES ($roomId, 'dm', $key, '{"kind":"system"}', $now, 'active', 0, 0, $now)`,
      { roomId, key: `agent:${agentId}|operator:${operatorId}`, now },
    )
    db.joinRoom(roomId, 'agent', agentId, now)
    db.joinRoom(roomId, 'operator', operatorId, now)
    const env: Envelope = {
      v: 1,
      id: newMessageId(),
      ts: now,
      from: { kind: 'operator', operatorId },
      to: { kind: 'agent', agentId },
      type: 'chat',
      text: 'from 0.1',
      sig: 'x'.repeat(86),
    }
    db.insertMessage(env, roomId, now)
    db.insertDelivery(env.id, { id: agentId, deviceId: 'd_0000000000000001' }, now, false)
    db.close()

    db = HubDb.open(dir, { create: false })
    expect(db.getRoom(roomId)).toBeUndefined()
    expect(db.getMessage(env.id)).toMatchObject({ roomId: TEAM_ROOM_ID, envelope: env })
    const found = db.all(AGENT_PAGE_SQL, { agentId, at: now + 1, rowid: 0, limit: 10 })
    expect(found.map((r) => r.id)).toEqual([env.id])
    db.close()
  })
})
