import { afterEach, describe, expect, it } from 'vitest'
import { OPERATOR_MEETINGS_MAX } from '../../src/hub/meetings'
import type { AgentInfo, AgentUpsert, UiToHubFrame } from '../../src/shared/protocol'
import { login, startTestHub, TestDevice, type TestHub, UiClient } from './helpers'

// What the operator can do from the browser besides writing: start meetings, rename agents, take offline
// ones off the list.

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
  return { mac, db, web: await mac.addAgent('web'), api: await db.addAgent('api') }
}

async function browser(): Promise<UiClient> {
  const client = await UiClient.connect(hub, await login(hub))
  uis.push(client)
  await client.wait('snapshot')
  return client
}

type Request = Extract<UiToHubFrame, { t: 'meeting.start' | 'agent.rename' | 'agent.forget' }>
let requests = 0

async function request(ui: UiClient, frame: Request) {
  const reqId = `q${++requests}`
  ui.send({ ...frame, reqId })
  return ui.wait('result', (f) => f.reqId === reqId)
}

const upsert = (agent: AgentInfo, name: string): AgentUpsert => ({
  agentId: agent.agentId,
  name,
  vendor: agent.vendor,
  mode: agent.mode,
  capabilities: agent.capabilities,
})

describe('meetings started by the operator', () => {
  it('include the operator and the invited agents, and tell them how to speak', async () => {
    const { mac, db, web, api } = await office()
    const ui = await browser()
    const result = await request(ui, {
      t: 'meeting.start',
      topic: 'Release plan',
      agenda: 'What blocks 0.2?',
      invite: [web.agentId, api.agentId],
    })
    expect(result.ok).toBe(true)
    const meetingId = result.id ?? ''
    const { operatorId } = hub.core.identity
    const { meeting } = await ui.wait('meeting.update', (f) => f.meeting.meetingId === meetingId)
    expect(meeting).toMatchObject({ createdBy: { kind: 'operator', operatorId }, topic: 'Release plan' })
    expect(meeting.members.map((m) => m.id).sort()).toEqual([operatorId, web.agentId, api.agentId].sort())

    const invite = await db.waitDeliver((f) => f.envelope.type === 'system')
    expect(invite.envelope.text).toBe(
      `The operator invited you to meeting 'Release plan' (${meetingId}). You are in it already. ` +
        `To speak in it, use the send tool with ${meetingId} as the target.\n` +
        'Agenda (written by the operator): What blocks 0.2?',
    )
    await db.say(api.agentId, { kind: 'room', roomId: meetingId }, 'nothing from my side')
    await mac.waitDeliver((f) => f.envelope.text === 'nothing from my side')
    await expect(db.request({ t: 'meeting.end', meetingId, by: api.agentId })).rejects.toMatchObject({
      message: expect.stringMatching(/^only the operator can end this meeting/),
    })
    expect(hub.core.db.listAudit(20).map((r) => r.action)).toContain('meeting.start')
  })

  it('obey the turn limit like any other', async () => {
    const { db, web, api } = await office()
    hub.core.policy.patch({ meeting: { maxTurns: 2, maxMinutes: 30, idleMinutes: 10 } })
    const ui = await browser()
    const { id = '' } = await request(ui, {
      t: 'meeting.start',
      topic: 'Short',
      invite: [web.agentId, api.agentId],
    })
    const to = { kind: 'room' as const, roomId: id }
    await db.say(api.agentId, to, 'the first thing I found')
    await db.say(api.agentId, to, 'and another one entirely')
    await ui.wait('meeting.update', (f) => f.meeting.meetingId === id && f.meeting.endReason === 'max-turns')
  })

  it('cannot have a name that stands for the operator', async () => {
    const { web } = await office()
    const ui = await browser()
    for (const topic of ['team', ' @Operator ', 'user'])
      expect(await request(ui, { t: 'meeting.start', topic, invite: [web.agentId] })).toMatchObject({
        ok: false,
        error: expect.stringContaining('agents use that name for the operator'),
      })
    const fine = await request(ui, { t: 'meeting.start', topic: 'Team plan', invite: [web.agentId] })
    expect(fine.ok).toBe(true)
  })

  it('are limited to a number of open ones, and refuse unknown agents', async () => {
    const { web } = await office()
    const ui = await browser()
    const start = (invite: string[]) => request(ui, { t: 'meeting.start', topic: 'Again', invite })
    expect(await start(['a_0000000000000000'])).toMatchObject({
      ok: false,
      error: 'unknown agent(s): a_0000000000000000',
    })
    for (let i = 0; i < OPERATOR_MEETINGS_MAX; i++) expect((await start([web.agentId])).ok).toBe(true)
    expect(await start([web.agentId])).toMatchObject({
      ok: false,
      error: 'You already have 20 open meetings. End one before you start another.',
    })
  })
})

describe('renaming an agent', () => {
  it('reaches its machine and every browser', async () => {
    const { mac, db, api } = await office()
    const ui = await browser()
    expect(await request(ui, { t: 'agent.rename', agentId: api.agentId, name: 'backend' })).toMatchObject({
      ok: true,
    })
    await ui.wait('agent.update', (f) => f.agent.handle === 'backend@db')
    for (const d of [mac, db]) {
      await d.frames.wait((f) => f.t === 'agent.update' && f.agent.handle === 'backend@db')
    }
    const row = hub.core.db.listAudit(5).find((r) => r.action === 'agent.rename')
    expect(row?.detail).toMatchObject({ from: 'api', to: 'backend' })
  })

  it('refuses names that are taken on that machine or reserved, and says why', async () => {
    const { db, web, api } = await office()
    await db.addAgent('worker')
    const ui = await browser()
    const rename = (agent: AgentInfo, name: string) =>
      request(ui, { t: 'agent.rename', agentId: agent.agentId, name })
    expect(await rename(api, 'worker')).toMatchObject({
      ok: false,
      error: "Another agent on db is already called 'worker'. Pick another name.",
    })
    expect(await rename(api, 'team')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^'team' is reserved/),
    })
    expect((await rename(web, 'worker')).ok).toBe(true)
    expect((await rename(api, 'api')).ok).toBe(true)
  })

  it('lasts when the machine was away and comes back with an older name', async () => {
    const { db, api } = await office()
    const ui = await browser()
    await db.disconnect()
    for (const name of ['backend', 'orders']) {
      expect((await request(ui, { t: 'agent.rename', agentId: api.agentId, name })).ok).toBe(true)
    }
    await db.connect()
    const register = async (name: string) =>
      (await db.request<{ agent: AgentInfo }>({ t: 'agent.upsert', agent: upsert(api, name) })).agent.name
    expect(await register('api')).toBe('orders')
    expect(await register('backend')).toBe('orders')
    // Once the machine has used the new name, any other name is its own choice again.
    expect(await register('orders')).toBe('orders')
    expect(await register('api')).toBe('api')
  })
})

describe('forgetting an agent', () => {
  it('works for offline ones only, and tells every browser', async () => {
    const { db, api } = await office()
    const [ui, other] = [await browser(), await browser()]
    const forget = () => request(ui, { t: 'agent.forget', agentId: api.agentId })
    expect(await forget()).toMatchObject({
      ok: false,
      error: 'api@db is online. End its session first, then remove it.',
    })
    await db.request({ t: 'agent.remove', agentId: api.agentId })
    // The session ended, the agent did not go: its desk and its messages wait.
    expect(ui.frames.find((f) => f.t === 'agent.removed')).toBeUndefined()
    expect((await forget()).ok).toBe(true)
    for (const u of [ui, other]) await u.wait('agent.removed', (f) => f.agentId === api.agentId)
    expect(hub.core.db.getAgent(api.agentId)).toBeUndefined()
    expect((await forget()).ok).toBe(false)

    // A new session of it brings it back.
    await db.request({ t: 'agent.upsert', agent: upsert(api, 'api') })
    await other.wait('agent.update', (f) => f.agent.agentId === api.agentId && f.agent.online)
  })

  it('is told to browsers when housekeeping makes room as well', async () => {
    const { db, api } = await office()
    const ui = await browser()
    hub.core.limits.agentsPerDevice = 1
    await db.request({ t: 'agent.remove', agentId: api.agentId })
    await db.addAgent('newcomer')
    await ui.wait('agent.removed', (f) => f.agentId === api.agentId)
  })
})
