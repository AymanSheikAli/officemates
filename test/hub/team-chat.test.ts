import { afterEach, describe, expect, it } from 'vitest'
import { verifyObject } from '../../src/shared/crypto'
import { newAgentId, newMessageId } from '../../src/shared/ids'
import { type AgentInfo, TEAM_ROOM_ID, type UiMessage } from '../../src/shared/protocol'
import { login, sleep, startTestHub, TestDevice, type TestHub, UiClient } from './helpers'

// The one chat where the operator and the agents talk: who gets a message, who may answer it, and what the
// browsers are told about it.

const TEAM = { kind: 'room' as const, roomId: TEAM_ROOM_ID }

let hub: TestHub
const devices: TestDevice[] = []
const uis: UiClient[] = []

afterEach(async () => {
  for (const u of uis.splice(0)) {
    expect(u.invalid).toEqual([])
    u.close()
  }
  for (const d of devices.splice(0)) {
    expect(d.invalidFrames).toEqual([])
    await d.disconnect()
  }
  await hub?.stop()
})

async function office() {
  hub = await startTestHub()
  const mac = await TestDevice.online(hub, 'mac')
  const db = await TestDevice.online(hub, 'db')
  devices.push(mac, db)
  const web = await mac.addAgent('web')
  const docs = await mac.addAgent('docs')
  const api = await db.addAgent('api')
  return { mac, db, web, docs, api }
}

async function browser(): Promise<UiClient> {
  const client = await UiClient.connect(hub, await login(hub))
  uis.push(client)
  await client.wait('snapshot')
  return client
}

const ids = (...agents: AgentInfo[]) => agents.map((a) => a.agentId)

/** Sends as the operator does and returns the message once the browser has it. */
async function say(ui: UiClient, text: string, to: AgentInfo[], replyTo?: string): Promise<UiMessage> {
  ui.send({
    t: 'operator.say',
    reqId: text.slice(0, 60),
    to: TEAM,
    recipients: ids(...to),
    text,
    ...(replyTo ? { replyTo } : {}),
  })
  const result = await ui.wait('result', (f) => f.reqId === text.slice(0, 60))
  expect(result).toMatchObject({ ok: true })
  return (await ui.wait('message', (f) => f.message.id === result.id)).message
}

describe('operator to agents', () => {
  it('sends one signed message to exactly the picked agents, with everyone named', async () => {
    const { mac, db, web, docs, api } = await office()
    const ui = await browser()
    const shown = await say(ui, 'who owns the login bug?', [web, api])

    expect(shown).toMatchObject({ to: TEAM, type: 'chat', fromLabel: 'operator', toLabel: 'web@mac, api@db' })
    expect(shown.delivery).toEqual({ state: 'delivered', recipients: 2, delivered: 2, acked: 0 })
    expect(shown.recipients).toEqual([
      { agentId: web.agentId, state: 'delivered' },
      { agentId: api.agentId, state: 'delivered' },
    ])

    const onMac = await mac.waitDeliver((f) => f.envelope.id === shown.id)
    expect(onMac.recipients).toEqual([web.agentId])
    expect(onMac.recipients).not.toContain(docs.agentId)
    expect(onMac.ui.toLabel).toBe('web@mac, api@db')
    expect(verifyObject(hub.handle.hubPublicKey, onMac.envelope)).toBe(true)
    const onDb = await db.waitDeliver((f) => f.envelope.id === shown.id)
    expect(onDb.recipients).toEqual([api.agentId])

    db.ack([shown.id])
    const half = await ui.wait('message.delivery', (f) => f.id === shown.id && f.delivery.acked === 1)
    expect(half.recipients).toEqual([
      { agentId: web.agentId, state: 'delivered' },
      { agentId: api.agentId, state: 'acked' },
    ])
  })

  it('leaves the list of readers out when there is one', async () => {
    const { db, api } = await office()
    const ui = await browser()
    const shown = await say(ui, 'just you', [api, api])
    expect(shown.recipients).toHaveLength(1)
    expect((await db.waitDeliver((f) => f.envelope.id === shown.id)).ui.toLabel).toBeUndefined()
  })

  it('turns a message to one agent into a team message', async () => {
    const { db, api } = await office()
    const ui = await browser()
    ui.send({ t: 'operator.say', to: { kind: 'agent', agentId: api.agentId }, text: 'hello api' })
    const { message } = await ui.wait('message', (f) => f.message.text === 'hello api')
    expect(message).toMatchObject({ to: TEAM, toLabel: 'api@db' })
    expect((await db.waitDeliver()).envelope.to).toEqual(TEAM)
    expect(hub.core.db.getMessage(message.id)?.roomId).toBe(TEAM_ROOM_ID)
  })

  it('sends nothing when one of the picked agents is gone, and names it', async () => {
    const { mac, db, web, api } = await office()
    const ui = await browser()
    const unknown = newAgentId()
    hub.handle.revokeDevice(db.deviceId)
    ui.send({
      t: 'operator.say',
      reqId: 'r1',
      to: TEAM,
      recipients: [web.agentId, api.agentId, unknown],
      text: 'x',
    })
    const result = await ui.wait('result', (f) => f.reqId === 'r1')
    expect(result.ok).toBe(false)
    expect(result.error).toBe(`Not sent: api@db, ${unknown} are not in the office any more.`)
    await sleep(50)
    expect(mac.delivered()).toEqual([])
    expect(ui.frames.find((f) => f.t === 'message')).toBeUndefined()
  })

  it('needs recipients in the team chat and refuses them anywhere else', async () => {
    const { mac, web, api } = await office()
    const ui = await browser()
    const { meeting } = await mac.request<{ meeting: { meetingId: string } }>({
      t: 'meeting.start',
      by: web.agentId,
      topic: 'Plan',
      invite: [api.agentId],
    })
    const refusal = async (reqId: string, frame: Record<string, unknown>) => {
      ui.ws.send(JSON.stringify({ t: 'operator.say', reqId, text: 'x', ...frame }))
      const result = await ui.wait('result', (f) => f.reqId === reqId)
      expect(result.ok).toBe(false)
      return result.error
    }
    expect(await refusal('none', { to: TEAM })).toBe('pick at least one agent for this message')
    expect(
      await refusal('meeting', {
        to: { kind: 'room', roomId: meeting.meetingId },
        recipients: [api.agentId],
      }),
    ).toMatch(/goes to everyone in it/)
    expect(
      await refusal('agent', { to: { kind: 'agent', agentId: api.agentId }, recipients: [api.agentId] }),
    ).toMatch(/team chat only/)
  })

  it('waits for offline agents and names the readers when it arrives later', async () => {
    const { db, web, api } = await office()
    const ui = await browser()
    await db.disconnect()
    const shown = await say(ui, 'when you are back', [web, api])
    expect(shown.recipients).toEqual([
      { agentId: web.agentId, state: 'delivered' },
      { agentId: api.agentId, state: 'queued' },
    ])
    await db.connect()
    const late = await db.waitDeliver((f) => f.envelope.id === shown.id)
    expect(late.ui.toLabel).toBe('web@mac, api@db')
    const update = await ui.wait('message.delivery', (f) => f.id === shown.id)
    expect(update.recipients?.map((r) => r.state)).toEqual(['delivered', 'delivered'])
  })

  it('reaches a hundred agents at once and tells how many more got it', async () => {
    const { db, web } = await office()
    hub.core.limits.agentsPerDevice = 200
    const crowd = await Promise.all(Array.from({ length: 99 }, (_, i) => db.addAgent(`agent-${i}`)))
    const ui = await browser()
    const shown = await say(ui, 'all hands', [web, ...crowd])
    expect(shown.recipients).toHaveLength(100)
    expect(shown.toLabel).toMatch(/^web@mac, agent-\d+@db, .* and \d+ more$/)
    expect(shown.toLabel.length).toBeLessThanOrEqual(200)
    const got = await db.waitDeliver((f) => f.envelope.id === shown.id)
    expect(got.recipients).toHaveLength(99)
    expect(got.ui.toLabel?.length).toBeLessThanOrEqual(400)
  })

  it('records who it went to in the audit log, and only a hash of the text', async () => {
    const { web, api } = await office()
    const ui = await browser()
    const shown = await say(ui, 'the password is hunter2', [web, api])
    const row = hub.core.db.listAudit(20).find((r) => r.action === 'operator.say')
    expect(row?.detail).toMatchObject({ messageId: shown.id, recipients: ids(web, api) })
    expect(JSON.stringify(row)).not.toContain('hunter2')
  })

  it('lists the readers of a meeting message too', async () => {
    const { mac, web, api } = await office()
    const ui = await browser()
    const { meeting } = await mac.request<{ meeting: { meetingId: string } }>({
      t: 'meeting.start',
      by: web.agentId,
      topic: 'Plan',
      invite: [api.agentId],
    })
    ui.send({ t: 'operator.say', to: { kind: 'room', roomId: meeting.meetingId }, text: 'hi both' })
    const { message } = await ui.wait('message', (f) => f.message.text === 'hi both')
    expect(message.recipients?.map((r) => r.agentId).sort()).toEqual(ids(web, api).sort())
  })
})

describe('agents to the operator', () => {
  it('shows an answer in every browser and to no other agent', async () => {
    const { mac, db, web, api } = await office()
    const browsers = [await browser(), await browser()]
    const [ui] = browsers as [UiClient]
    const question = await say(ui, 'status?', [web, api])
    const answer = db.envelope(api.agentId, TEAM, 'all green', 'answer', { replyTo: question.id })
    expect(await db.sendEnvelope(answer)).toEqual({ deliveredTo: 0, queued: 0 })
    for (const b of browsers) {
      const { message } = await b.wait('message', (f) => f.message.id === answer.id)
      expect(message).toMatchObject({
        type: 'answer',
        replyTo: question.id,
        fromLabel: 'api@db',
        toLabel: 'operator',
      })
      expect(message.delivery).toBeUndefined()
      expect(message.recipients).toBeUndefined()
    }
    await sleep(50)
    expect(mac.delivered().map((f) => f.envelope.id)).toEqual([question.id])
  })

  it('lets any agent write first', async () => {
    const { mac, docs } = await office()
    const ui = await browser()
    for (const type of ['chat', 'ask'] as const) {
      await mac.say(docs.agentId, TEAM, `a ${type}`, type)
      await ui.wait('message', (f) => f.message.text === `a ${type}` && f.message.type === type)
    }
  })

  it('takes a reply only from an agent that got the message', async () => {
    const { mac, web, docs, api } = await office()
    const ui = await browser()
    const question = await say(ui, 'for api only', [api])
    for (const type of ['answer', 'chat', 'ask'] as const) {
      const forged = mac.say(web.agentId, TEAM, 'me!', type, { replyTo: question.id })
      await expect(forged, type).rejects.toMatchObject({
        code: 'forbidden',
        message: 'you can only answer messages sent to you',
      })
    }
    await expect(mac.say(docs.agentId, TEAM, 'x', 'answer')).rejects.toMatchObject({ code: 'bad_request' })
    await expect(
      mac.say(docs.agentId, TEAM, 'x', 'answer', { replyTo: newMessageId() }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('shows answers while the office is paused; messages to agents wait', async () => {
    const { db, api } = await office()
    const ui = await browser()
    const question = await say(ui, 'before the pause', [api])
    hub.core.policy.setPaused(true, Date.now())
    await db.say(api.agentId, TEAM, 'done', 'answer', { replyTo: question.id })
    await ui.wait('message', (f) => f.message.text === 'done')
    const held = await say(ui, 'during the pause', [api])
    // The page says on the message that it waits; a toast on top would say it twice.
    expect(ui.frames.items.filter((f) => f.t === 'toast' && f.text.includes('your message'))).toEqual([])
    expect(held.recipients).toEqual([{ agentId: api.agentId, state: 'queued' }])
    await sleep(50)
    expect(db.delivered().map((f) => f.envelope.id)).toEqual([question.id])
    hub.core.policy.setPaused(false, Date.now())
    await db.waitDeliver((f) => f.envelope.id === held.id)
  })

  it('refuses a replayed message and anything from a revoked machine', async () => {
    const { db, api } = await office()
    const ui = await browser()
    const once = db.envelope(api.agentId, TEAM, 'once')
    await db.sendEnvelope(once)
    await expect(db.sendEnvelope(once)).rejects.toMatchObject({ code: 'conflict' })
    hub.handle.revokeDevice(db.deviceId)
    expect(() =>
      hub.core.messaging.agentSend(db.deviceId, db.envelope(api.agentId, TEAM, 'still here'), Date.now()),
    ).toThrow(/not approved/)
    await sleep(50)
    const texts = ui.frames.items.flatMap((f) => (f.t === 'message' ? [f.message.text] : []))
    expect(texts).toEqual(['once'])
  })

  it('counts toward the rate limit of the agent', async () => {
    const { db, api } = await office()
    hub.core.policy.patch({ rate: { perAgentPerMinute: 2 } })
    await db.say(api.agentId, TEAM, 'one')
    await db.say(api.agentId, TEAM, 'two')
    await expect(db.say(api.agentId, TEAM, 'three')).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('never brakes the team chat for looking like a loop', async () => {
    const { db, api } = await office()
    for (let i = 0; i < 8; i++) await db.say(api.agentId, TEAM, 'ok')
    expect(hub.core.db.getRoom(TEAM_ROOM_ID)?.status).toBe('active')
  })
})

describe('the operator answers a question', () => {
  it('sends an answer to the agent that asked, a chat message otherwise', async () => {
    const { mac, db, web, api } = await office()
    const ui = await browser()
    const ask = db.envelope(api.agentId, TEAM, 'staging or production?', 'ask')
    await db.sendEnvelope(ask)

    const answer = await say(ui, 'staging', [api], ask.id)
    expect(answer).toMatchObject({ type: 'answer', replyTo: ask.id })
    expect((await db.waitDeliver((f) => f.envelope.id === answer.id)).envelope.type).toBe('answer')

    // Somebody else's question: web is not waiting for an answer to it.
    const quoted = await say(ui, 'look what api asks', [web], ask.id)
    expect(quoted).toMatchObject({ type: 'chat', replyTo: ask.id })
    await mac.waitDeliver((f) => f.envelope.id === quoted.id)

    const plain = db.envelope(api.agentId, TEAM, 'deployed')
    await db.sendEnvelope(plain)
    expect(await say(ui, 'thanks', [api], plain.id)).toMatchObject({ type: 'chat', replyTo: plain.id })
  })

  it('refuses to reply to a message that does not exist', async () => {
    const { api } = await office()
    const ui = await browser()
    ui.send({
      t: 'operator.say',
      reqId: 'r',
      to: TEAM,
      recipients: [api.agentId],
      replyTo: newMessageId(),
      text: 'x',
    })
    const result = await ui.wait('result')
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/not in the office any more/) })
  })
})

describe('the team room itself', () => {
  it('exists from the start, survives housekeeping and never shows up as a meeting', async () => {
    await office()
    expect(hub.core.db.getRoom(TEAM_ROOM_ID)).toMatchObject({ kind: 'dm', dmKey: 'team', status: 'active' })
    hub.core.now = () => Date.now() + 2 * hub.core.limits.messageRetentionMs
    hub.core.housekeeping(hub.core.now(), true)
    expect(hub.core.db.getRoom(TEAM_ROOM_ID)).toBeDefined()
    expect(hub.core.db.listOpenMeetings()).toEqual([])
    const ui = await browser()
    ui.send({ t: 'meeting.end', meetingId: TEAM_ROOM_ID })
    await ui.wait('toast', (f) => f.text === 'unknown meeting')
  })

  it('tells an agent there when its message queue overflowed', async () => {
    const { mac, db, web, api } = await office()
    hub.core.limits.queuedPerAgent = 3
    await db.disconnect()
    for (let i = 0; i < 5; i++) {
      await mac.say(web.agentId, { kind: 'agent', agentId: api.agentId }, `finding ${i}`)
    }
    const ui = await browser()
    const { messages } = await ui.wait('snapshot')
    expect(messages.find((m) => m.type === 'system' && m.text.includes('given up unread'))).toMatchObject({
      roomId: TEAM_ROOM_ID,
      to: { kind: 'agent', agentId: api.agentId },
    })
  })
})
