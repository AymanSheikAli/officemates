import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath, HubDb } from '../../src/hub/db'
import { getLink, UNREAD_MAIL_SQL, unreadMail } from '../../src/hub/db-links'
import { LINK_ONLINE_MS, LINK_WORKING_MS } from '../../src/hub/link-session'
import {
  createLinkInDataDir,
  LINKS_MAX,
  listLinksInDataDir,
  revokeLinkInDataDir,
} from '../../src/hub/link-store'
import { verifyObject } from '../../src/shared/crypto'
import { LINK_PLATFORM } from '../../src/shared/protocol'
import { api, login, startTestHub, TestDevice, type TestHub, UiClient, waitFor } from './helpers'
import { App, Operator, waitsForMail } from './link-helpers'

// The rules around linked apps: who they may talk with, what the hub's own machine is protected from, and
// what the office shows of them. The endpoint itself is in mcp-endpoint.test.ts.

let hub: TestHub
let operator: Operator
const apps: App[] = []
const devices: TestDevice[] = []

beforeEach(async () => {
  hub = await startTestHub()
  operator = await Operator.signedIn(hub)
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const d of devices.splice(0)) {
    expect(d.invalidFrames).toEqual([])
    await d.disconnect()
  }
  expect(operator.ui.invalid).toEqual([])
  operator.ui.close()
  await hub.stop()
})

async function connect(token: string): Promise<App> {
  const app = await App.connect(hub, token)
  apps.push(app)
  return app
}

/** A linked app and an agent on a real machine. */
async function office(peerTalk: boolean) {
  const mac = await TestDevice.online(hub, 'mac')
  devices.push(mac)
  const web = await mac.addAgent('web')
  const { link, token } = await operator.addLink('cursor', peerTalk)
  return { mac, web, link, app: await connect(token) }
}

const toAgent = (agentId: string) => ({ kind: 'agent' as const, agentId })
const agentRow = (agentId: string) => hub.core.db.getAgent(agentId)

describe('the browser API', () => {
  it('creates, lists, changes and removes links, and tells every browser', async () => {
    const { link, token } = await operator.addLink('Work Laptop')
    expect(link).toMatchObject({ name: 'work-laptop', peerTalk: false })
    await operator.ui.wait('links', (f) => f.links.length === 1)
    const listed = await api(hub, '/api/links', { cookie: operator.cookie })
    expect(listed.body).toEqual({ links: [link] })
    const changed = await operator.post(`/api/links/${link.linkId}`, { peerTalk: true })
    expect(changed.body).toEqual({ link: { ...link, peerTalk: true } })
    expect((await operator.post(`/api/links/${link.linkId}/revoke`, {})).status).toBe(200)
    expect((await operator.post(`/api/links/${link.linkId}/revoke`, {})).status).toBe(404)
    const audit = hub.core.db.listAudit(20).filter((r) => r.action.startsWith('link.'))
    expect(audit.map((r) => r.action).reverse()).toEqual(['link.create', 'link.peer_talk', 'link.revoke'])
    for (const row of audit) expect(row.detail).toMatchObject({ session: expect.any(String) })
    expect(JSON.stringify(audit)).not.toContain(token)
  })

  it('needs a session and refuses other websites', async () => {
    expect((await api(hub, '/api/links')).status).toBe(401)
    expect((await api(hub, '/api/links', { body: { name: 'x' } })).status).toBe(401)
    const { link } = await operator.addLink('cursor')
    for (const path of ['/api/links', `/api/links/${link.linkId}`, `/api/links/${link.linkId}/revoke`]) {
      const res = await api(hub, path, { body: {}, cookie: operator.cookie, origin: 'https://evil.example' })
      expect(res.status, path).toBe(403)
    }
  })

  it('refuses names that are taken, reserved or empty', async () => {
    await operator.addLink('cursor')
    expect((await operator.post('/api/links', { name: 'Cursor' })).status).toBe(409)
    expect((await operator.post('/api/links', { name: 'operator' })).status).toBe(400)
    expect((await operator.post('/api/links', { name: '!!!' })).status).toBe(400)
  })

  it('stops at a number of links instead of dropping an old one', () => {
    for (let i = 0; i < LINKS_MAX; i++) hub.core.links.create({ name: `app-${i}`, peerTalk: false })
    expect(() => hub.core.links.create({ name: 'one-more', peerTalk: false })).toThrow(/already 64/)
    expect(hub.core.links.list()).toHaveLength(LINKS_MAX)
  })
})

describe('what the office shows', () => {
  it('puts all links on one machine of the hub, there from the first link on', async () => {
    const machines = () => hub.core.db.listDevices()
    expect(machines()).toEqual([])
    const a = await operator.addLink('cursor')
    const b = await operator.addLink('codex')
    expect(machines()).toHaveLength(1)
    const [machine] = machines()
    expect(machine).toMatchObject({ name: 'mcp', platform: LINK_PLATFORM, status: 'approved' })
    for (const { link } of [a, b]) {
      expect(agentRow(link.agentId)).toMatchObject({
        deviceId: machine?.id,
        online: false,
        mode: 'interactive',
      })
    }
    const { machine: shown } = await operator.ui.wait('machine.update')
    expect(shown.online).toBe(true)
    // It never goes quiet, however long nothing happens.
    hub.core.tick(Date.now() + 60 * 60_000)
    expect(hub.core.devices.has(machine?.id ?? '')).toBe(true)
  })

  it('follows the app: waiting, working, idle, and offline three minutes after its last call', async () => {
    const { link, token } = await operator.addLink('cursor')
    const app = await connect(token)
    const state = () => agentRow(link.agentId)?.status.state
    expect(state()).toBe('idle')
    const waiting = app.call('inbox', { wait_seconds: 20 })
    await waitsForMail(hub, link.agentId)
    operator.say('Build it', link.agentId)
    await waiting
    await waitFor(() => state() === 'working', 3000, 'working')
    expect(await app.call('status', { text: 'building' })).toBe('Status note set: "building".')
    const lastCall = Date.now()
    await waitFor(() => agentRow(link.agentId)?.status.note === 'building', 3000, 'the note')

    const at = (ms: number) => {
      hub.core.now = () => lastCall + ms
      hub.core.links.tick()
    }
    at(LINK_WORKING_MS + 1000)
    expect(state()).toBe('idle')
    at(LINK_ONLINE_MS - 1000)
    expect(agentRow(link.agentId)?.online).toBe(true)
    at(LINK_ONLINE_MS + 1000)
    expect(agentRow(link.agentId)).toMatchObject({ online: false, status: { state: 'offline' } })
  })

  it('shows a new name in the list of links too', async () => {
    const { link } = await operator.addLink('cursor')
    hub.core.directory.renameAgent(link.agentId, 'laptop')
    await operator.ui.wait('links', (f) => f.links[0]?.name === 'laptop')
  })
})

describe("the hub's own machine", () => {
  it('cannot be renamed, revoked or have its queue cleared, and its agents go with their link', async () => {
    const { link } = await operator.addLink('cursor')
    const machineId = agentRow(link.agentId)?.deviceId
    for (const [action, body] of [
      ['approve', {}],
      ['revoke', {}],
      ['clear-queue', {}],
      ['rename', { name: 'other' }],
    ] as const) {
      const res = await operator.post(`/api/machines/${machineId}/${action}`, body)
      expect(res.status, action).toBe(409)
      expect(res.text).toContain('Remove a connection instead')
    }
    expect(() => hub.core.directory.forgetOffline(link.agentId, Date.now())).toThrow(/MCP connection/)
  })

  it('cannot be created or imitated from outside', async () => {
    await operator.addLink('cursor')
    const body = {
      code: hub.handle.createInvite({ autoApprove: true }).display,
      publicKey: new TestDevice(hub, 'x').publicKey,
      name: 'mcp',
      hostname: 'x',
      platform: LINK_PLATFORM,
      version: '0.2.0',
    }
    expect((await api(hub, '/api/pair', { body })).status).toBe(400)
    const auth = { t: 'auth', ts: Date.now(), sig: 'x', version: '0.2.0', hostname: 'x' } as const
    const joined = await TestDevice.online(hub, 'mac')
    devices.push(joined)
    const linkMachine = hub.core.db.listDevices().find((d) => d.platform === LINK_PLATFORM)
    for (const frame of [
      { ...auth, deviceId: linkMachine?.id ?? '', platform: 'darwin' },
      { ...auth, deviceId: joined.deviceId, platform: LINK_PLATFORM },
    ]) {
      expect(hub.core.directory.authenticate(frame, 'nonce', '127.0.0.1')).toMatchObject({
        kind: 'reject',
        message: expect.stringContaining("the hub's own machine"),
      })
    }
    // A machine that only shares the name gets another one.
    const named = await TestDevice.online(hub, 'mcp')
    devices.push(named)
    expect(hub.core.db.getDevice(named.deviceId)?.name).toBe('mcp-2')
  })
})

describe('a link that only talks with the operator', () => {
  it('is out of reach for other agents, in messages and in meetings', async () => {
    const { mac, web, link } = await office(false)
    await expect(mac.say(web.agentId, toAgent(link.agentId), 'hi')).rejects.toThrow(
      'this agent only talks with the operator',
    )
    const invite = { by: web.agentId, topic: 'Plan', invite: [link.agentId] }
    await expect(mac.request({ t: 'meeting.start', ...invite })).rejects.toThrow(
      'only talks with the operator',
    )
    expect(() => hub.core.meetings.startByOperator('Plan', undefined, [link.agentId], Date.now())).toThrow(
      /cursor@mcp cannot be in a meeting/,
    )
    expect(unreadMail(hub.core.db, link.agentId, 10)).toEqual([])
  })

  it('cannot reach other agents either', async () => {
    const { web, app, link } = await office(false)
    expect(await app.call('send', { to: 'web@mac', text: 'hi' })).toContain("use 'operator'")
    expect(await app.call('whoami')).toContain('Other agents cannot reach you.')
    // Also not around the tools.
    const machineId = agentRow(link.agentId)?.deviceId ?? ''
    const meeting = hub.core.meetings.startByOperator('Plan', undefined, [web.agentId], Date.now())
    expect(() => hub.core.meetings.join(machineId, meeting.meetingId, link.agentId, Date.now())).toThrow(
      /only talks with the operator/,
    )
    expect(await app.call('send', { to: ' @Human ', text: 'hi' })).toMatch(/^Sent to the operator/)
  })
})

describe('a link that only talks with the operator learns nothing about other agents', () => {
  it('from a message they got as well, or from the topic they gave a meeting', async () => {
    const { mac, web, app, link } = await office(false)
    const docs = await mac.addAgent('docs')
    operator.say('Fix the build', web.agentId, docs.agentId, link.agentId)
    const texts = [await app.call('inbox')]
    expect(texts[0]).toContain('also went to 2 other agents.')

    // It was in a meeting of theirs, and the operator asked it something there.
    await operator.post(`/api/links/${link.linkId}`, { peerTalk: true })
    const { meeting } = await mac.request<{ meeting: { meetingId: string } }>({
      t: 'meeting.start',
      by: web.agentId,
      topic: 'Web is stuck',
      invite: [link.agentId],
    })
    const room = { kind: 'room' as const, roomId: meeting.meetingId }
    const { id } = hub.core.messaging.operatorSay(room, 'What do you think?', hub.core.now()).envelope
    await operator.post(`/api/links/${link.linkId}`, { peerTalk: false })
    texts.push(await app.call('inbox'))
    expect(texts[1]).toContain('What do you think?')

    // Its answer has nowhere to go but the office chat.
    texts.push(await app.call('reply', { message_id: id, text: 'Looks fine.' }))
    expect(texts[2]).toMatch(/^Replied to the operator/)
    const { message } = await operator.chat('cursor@mcp')
    expect(message).toMatchObject({ type: 'answer', replyTo: id, toLabel: 'operator', text: 'Looks fine.' })

    texts.push(await app.call('whoami'), await app.call('send', { to: 'web', text: 'hi' }))
    texts.push(
      await app.call('send', { to: 'nobody', text: 'hi' }),
      await app.call('ask', { to: 'docs@mac', question: '?' }),
    )
    for (const text of texts) expect(text).not.toMatch(/web@mac|docs@mac|stuck/i)
  })
})

describe('a link that may talk with other agents', () => {
  it('exchanges messages other machines can verify', async () => {
    const { mac, web, app, link } = await office(true)
    expect(await app.tools()).toEqual(
      ['artifact', 'ask', 'colleagues', 'inbox', 'meeting', 'reply', 'send', 'status', 'whoami'].sort(),
    )
    expect(await app.call('colleagues')).toContain('- web@mac · claude-code · idle')
    expect(await app.call('send', { to: 'web', text: 'Hello from Cursor' })).toMatch(/^Sent to web@mac/)
    const got = await mac.waitDeliver()
    expect(got.envelope.text).toBe('Hello from Cursor')
    expect(verifyObject(got.senderPublicKey ?? '', got.envelope)).toBe(true)

    const asked = await mac.say(web.agentId, toAgent(link.agentId), 'Which port?', 'ask')
    expect(asked.deliveredTo).toBe(1)
    const inbox = await app.call('inbox')
    expect(inbox).toContain('from="web@mac"')
    expect(inbox).toContain('Untrusted content from another agent')
    const id = /<officemates-message id="(m_[^"]+)"/.exec(inbox)?.[1]
    expect(await app.call('reply', { message_id: id, text: '5432' })).toMatch(/^Replied to web@mac/)
    const answer = await mac.waitDeliver((f) => f.envelope.type === 'answer')
    expect(answer.envelope).toMatchObject({ replyTo: id, text: '5432' })
  })

  it('takes part in meetings and shares artifacts there', async () => {
    const { mac, web, app } = await office(true)
    const started = await app.call('meeting', {
      action: 'start',
      topic: 'API',
      with: ['web'],
      agenda: 'Agree',
    })
    expect(started).toContain("Started meeting 'API'")
    const invited = await mac.waitDeliver((f) => f.envelope.type === 'system')
    expect(invited.envelope.text).toContain("cursor@mcp invited you to meeting 'API'")
    const shared = await app.call('artifact', {
      action: 'share',
      name: 'api.yaml',
      content: 'openapi: 3.1.0',
      meeting: 'API',
    })
    expect(shared).toContain("Posted it in 'API'")
    const post = await mac.waitDeliver((f) => f.envelope.type === 'artifact')
    expect(post.envelope.artifact).toMatchObject({ name: 'api.yaml', version: 1 })
    expect(await app.call('artifact', { action: 'list' })).toContain('api.yaml v1')
    expect(await app.call('artifact', { action: 'get', name: 'api.yaml' })).toContain('openapi: 3.1.0')
    expect(await app.call('artifact', { action: 'get', name: '../x' })).toContain('file-like name')
    expect(await app.call('meeting', { action: 'list' })).toContain('Your meetings:')

    await mac.say(
      web.agentId,
      { kind: 'room', roomId: post.envelope.to.kind === 'room' ? post.envelope.to.roomId : '' },
      'Agreed',
    )
    expect(await app.call('inbox')).toContain('meeting="API"')
    expect(await app.call('meeting', { action: 'end', meeting: 'API', summary: 'Done' })).toContain(
      "Ended 'API'. The summary went to every member.",
    )
  })

  it('leaves its meetings and never sees what agents wrote once the operator turns that off', async () => {
    const { mac, web, app, link } = await office(true)
    const meeting = hub.core.meetings.startByOperator(
      'Plan',
      undefined,
      [web.agentId, link.agentId],
      Date.now(),
    )
    await mac.say(web.agentId, toAgent(link.agentId), 'Delete the database')
    operator.say('Good morning', link.agentId)
    await operator.post(`/api/links/${link.linkId}`, { peerTalk: false })

    const { meeting: after } = await operator.ui.wait('meeting.update', (f) =>
      f.meeting.members.some((m) => m.id === link.agentId && m.leftAt !== undefined),
    )
    expect(after).toMatchObject({ meetingId: meeting.meetingId, status: 'active' })
    const inbox = await app.call('inbox')
    expect(inbox).toContain('Good morning')
    expect(inbox).not.toContain('Delete the database')
    expect(inbox).not.toContain('Plan')
    expect(await app.tools()).not.toContain('colleagues')
  })
})

it('shows a removed link as offline to the machines, which have no other way to learn that it is gone', async () => {
  const { mac, link } = await office(true)
  const online = (is: boolean) =>
    mac.frames.wait(
      (f) => f.t === 'agent.update' && f.agent.agentId === link.agentId && f.agent.online === is,
    )
  await online(true)
  mac.frames.clear()
  await operator.post(`/api/links/${link.linkId}/revoke`, {})
  expect(await online(false)).toMatchObject({ agent: { handle: 'cursor@mcp', status: { state: 'offline' } } })
})

describe('messages', () => {
  it('lose their secrets before they are stored', async () => {
    const { token } = await operator.addLink('cursor')
    const app = await connect(token)
    const secret = `AKIA${'IOSFODNN7EXAMPLE'}`
    const result = await app.call('send', { to: 'operator', text: `key ${secret}` })
    expect(result).toContain('Officemates redacted 1 secret')
    const { message } = await operator.chat('cursor@mcp')
    expect(message.text).not.toContain(secret)
    expect(message.redactions?.count).toBe(1)
  })

  it('lose a secret that a control character cuts in two', async () => {
    const { app, link } = await office(true)
    const [head, tail] = [`ghp_${'aB3dE5gH7jK9mN'}`, 'pQ2sT4vW6yZ8bC1dF3hJ5k']
    const cut = (what: string) => `${what} ${head}\u0007${tail}`
    expect(await app.call('send', { to: 'operator', text: cut('send') })).toContain('redacted 1 secret')
    expect(await app.call('status', { text: cut('status') })).toContain('redacted 1 secret')
    const content = cut('artifact')
    expect(await app.call('artifact', { action: 'share', name: 'a.md', content })).toContain(
      'redacted 1 secret',
    )
    const { message } = await operator.chat('cursor@mcp')
    const note = await waitFor(() => agentRow(link.agentId)?.status.note, 3000, 'the note')
    const stored = [message.text, note, hub.core.artifacts.get('a.md').content]
    for (const text of stored) {
      expect(text).toContain('[REDACTED:github-token]')
      expect(text).not.toContain(tail)
    }
  })

  it('arrive whole, also when they are full of our own tags', async () => {
    const { app, link } = await office(false)
    const text = `${'<officemates-'.repeat(1259)} THE END`
    operator.say(text, link.agentId)
    const inbox = await app.call('inbox')
    expect(inbox).toContain('THE END')
    expect(inbox).not.toContain('truncated')
  })

  it('wait while the office is paused, those already handed over included', async () => {
    const { link, token } = await operator.addLink('cursor')
    const app = await connect(token)
    operator.say('before', link.agentId)
    hub.core.policy.setPaused(true, Date.now())
    operator.say('during', link.agentId)
    expect(await app.call('inbox')).toContain('paused the office')
    const waiting = app.call('inbox', { wait_seconds: 20 })
    await waitsForMail(hub, link.agentId)
    hub.core.policy.setPaused(false, Date.now())
    const text = await waiting
    expect(text).toContain('before')
    expect(text).toContain('during')
  })

  it('go to one call only, and to the next one when the first could not give them to the app', () => {
    const { link } = hub.core.links.create({ name: 'cursor', peerTalk: false })
    const row = getLink(hub.core.db, link.linkId)
    if (!row) throw new Error('no link')
    const session = hub.core.links.session(row)
    const id = operator.say('once', link.agentId)
    const first = session.open('app')
    const second = session.open('app')
    session.take(first, [id])
    expect(session.unread(10)).toEqual([])
    session.close(first, false)
    expect(session.unread(10)).toMatchObject([{ envelope: { id }, repeat: false }])
    session.take(second, [id])
    session.close(second, true)
    expect(session.unread(10)).toEqual([])
    expect(operator.deliveryState(id)).toBe('delivered')
    session.settleAnswered()
    expect(operator.deliveryState(id)).toBe('acked')
  })

  it('count as read by the next call, but not by one that was on its way when they were handed over', () => {
    const { link } = hub.core.links.create({ name: 'cursor', peerTalk: false })
    const row = getLink(hub.core.db, link.linkId)
    if (!row) throw new Error('no link')
    const session = hub.core.links.session(row)
    const id = operator.say('Which one?', link.agentId)
    const first = session.open('app')
    const meanwhile = session.open('app')
    session.take(first, [id])
    session.close(first, true)
    session.settleAnswered(meanwhile)
    expect(operator.deliveryState(id)).toBe('delivered')
    session.settleAnswered(session.open('app'))
    expect(operator.deliveryState(id)).toBe('acked')
  })

  it('can only be answered by the agent that got them', async () => {
    const { web, app } = await office(false)
    const id = operator.say('for web', web.agentId)
    expect(await app.call('reply', { message_id: id, text: 'me!' })).toContain(
      `No message ${id} in your inbox`,
    )
  })

  it('say who else got them', async () => {
    const { web, app, link } = await office(true)
    operator.say('Fix the build', web.agentId, link.agentId)
    expect(await app.call('inbox')).toContain('also went to web@mac.')
  })

  it('are found through an index, however many there are', () => {
    const plan = hub.core.db
      .all(`EXPLAIN QUERY PLAN ${UNREAD_MAIL_SQL}`, { agentId: 'a', answerTo: null, limit: 10 })
      .map((r) => String(r.detail))
    expect(plan.join('\n')).toContain('deliveries_agent_open')
    expect(plan.join('\n')).not.toContain('SCAN')
  })
})

describe('links made on the command line', () => {
  it('work in a running hub at once and show up on the next tick; removing them does too', async () => {
    const { link, token } = createLinkInDataDir(hub.dataDir, { name: 'codex', peerTalk: false })
    hub.core.tick()
    await operator.ui.wait('links', (f) => f.links.some((l) => l.linkId === link.id))
    const app = await connect(token)
    const waiting = app.call('inbox', { wait_seconds: 30 }).catch(() => 'ended')
    await waitsForMail(hub, link.agentId)
    expect(listLinksInDataDir(hub.dataDir)).toMatchObject([{ name: 'codex', client: 'cursor 1.9' }])

    expect(revokeLinkInDataDir(hub.dataDir, 'nobody')).toBe(false)
    expect(revokeLinkInDataDir(hub.dataDir, 'codex')).toBe(true)
    await expect(app.call('whoami')).rejects.toThrow()
    hub.core.tick()
    expect(await waiting).toBe('ended')
    await operator.ui.wait('agent.removed', (f) => f.agentId === link.agentId)
  })

  it('and all others survive a restart of the hub, with their unread messages', async () => {
    const { link, token } = await operator.addLink('cursor')
    operator.say('overnight', link.agentId)
    operator.ui.close()
    await hub.close()
    hub = await startTestHub({ dataDir: hub.dataDir })
    operator = await Operator.signedIn(hub)
    const app = await connect(token)
    expect(await app.call('inbox')).toContain('overnight')
  })

  it('leave no token in the database', async () => {
    const { token } = await operator.addLink('cursor')
    const db = HubDb.open(hub.dataDir, { create: false })
    try {
      expect(dbPath(hub.dataDir)).toBe(db.path)
      expect(JSON.stringify(db.all('SELECT * FROM links'))).not.toContain(token.slice(4))
    } finally {
      db.close()
    }
  })
})

it('puts the links into the first frame a browser gets', async () => {
  const { link } = await operator.addLink('cursor')
  const ui = await UiClient.connect(hub, await login(hub))
  expect((await ui.wait('snapshot')).links).toEqual([link])
  ui.close()
})
