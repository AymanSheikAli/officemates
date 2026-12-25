import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LINK_CALLS_MAX } from '../../src/hub/link-session'
import { startTestHub, type TestHub, waitFor } from './helpers'
import { App, answerOf, type Era, mcpUrl, Operator, postMcp, rpc, waitsForMail } from './link-helpers'

// POST /mcp, as apps use it: with the real MCP client on both protocol versions, and with plain HTTP
// requests the way Cursor and Codex send them.

let hub: TestHub
let operator: Operator
const apps: App[] = []

beforeEach(async () => {
  hub = await startTestHub()
  operator = await Operator.signedIn(hub)
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  expect(operator.ui.invalid).toEqual([])
  operator.ui.close()
  await hub.stop()
})

async function connect(token: string, era?: Era, name?: string): Promise<App> {
  const app = await App.connect(hub, token, era, name)
  apps.push(app)
  return app
}

const post = (token: string | undefined, body: unknown, headers: Record<string, string> = {}) =>
  postMcp(hub, token, body, { headers })

describe.each<Era>(['legacy', '2026-07-28'])('an app on the %s protocol', (era) => {
  it('gets the tools for talking with the operator, and instructions that name it', async () => {
    const { token, url } = await operator.addLink('My Cursor')
    expect(url).toBe(mcpUrl(hub).href)
    expect(token).toMatch(/^omk_[A-Za-z0-9_-]{43}$/)
    const app = await connect(token, era)
    expect(await app.tools()).toEqual(['ask', 'inbox', 'reply', 'send', 'status', 'whoami'])
    const instructions = app.client.getInstructions() ?? ''
    expect(instructions).toContain('You are my-cursor@mcp')
    expect(instructions).toContain('call inbox with wait_seconds 45')
    expect(instructions.length).toBeLessThan(4096)
    const prompt = await app.client.getPrompt({ name: 'join' })
    expect(JSON.stringify(prompt.messages)).toContain('until I tell you to stop')
  })

  it('receives a message while it waits, answers it, and the office sees both', async () => {
    const { token, link } = await operator.addLink('cursor')
    const app = await connect(token, era)
    const waiting = app.call('inbox', { wait_seconds: 20 })
    await waitsForMail(hub, link.agentId)
    const id = operator.say('Which branch are you on?', link.agentId)
    const text = await waiting
    expect(text).toContain('Which branch are you on?')
    expect(text).toContain(id)
    expect(operator.deliveryState(id)).toBe('delivered')
    expect(await app.call('reply', { message_id: id, text: 'On main.' })).toMatch(
      /^Replied to the operator \(m_/,
    )
    expect(operator.deliveryState(id)).toBe('acked')
    const { message } = await operator.chat('cursor@mcp')
    expect(message).toMatchObject({ type: 'answer', replyTo: id, text: 'On main.', toLabel: 'operator' })
    expect(await app.call('inbox')).toContain('No new messages.')
  })

  it('asks the operator and gets the answer back in the same call', async () => {
    const { token, link } = await operator.addLink('cursor')
    const app = await connect(token, era)
    const asked = app.call('ask', { to: 'operator', question: 'Ship it?', wait_seconds: 20 })
    const { message } = await operator.chat('cursor@mcp')
    expect(message.type).toBe('ask')
    // An inbox call at the same time must not take the answer away from the question.
    const inbox = app.call('inbox', { wait_seconds: 1 })
    hub.core.messaging.operatorSay(message.to, 'Yes, ship it.', hub.core.now(), {
      recipients: [link.agentId],
      replyTo: message.id,
    })
    const answer = await asked
    expect(answer).toMatch(/^Answer to your question m_/)
    expect(answer).toContain('Yes, ship it.')
    expect(await inbox).toContain('No new messages.')
  })
})

it('tells an app on the 2026 protocol when it gets more tools', async () => {
  const { token, link } = await operator.addLink('cursor')
  const lists: string[][] = []
  const client = new Client(
    { name: 'cursor', version: '1.9' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      listChanged: {
        tools: { onChanged: (_error, tools) => void lists.push((tools ?? []).map((t) => t.name)) },
      },
    },
  )
  const requestInit = { headers: { Authorization: `Bearer ${token}` } }
  await client.connect(new StreamableHTTPClientTransport(mcpUrl(hub), { requestInit }))
  await operator.post(`/api/links/${link.linkId}`, { peerTalk: true })
  await waitFor(() => lists.some((names) => names.includes('colleagues')), 3000, 'the new tools')
  await client.close()
})

describe('plain HTTP requests', () => {
  it('serve initialize, tools/list and tools/call without a session', async () => {
    const { token, link } = await operator.addLink('codex')
    const init = await post(
      token,
      rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'codex-mcp-client', version: '0.50.0' },
      }),
    )
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBeNull()
    expect(await answerOf(init)).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'officemates' },
    })
    const ready = await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(ready.status).toBe(202)
    const version = { 'MCP-Protocol-Version': '2025-06-18' }
    const tools = await answerOf(await post(token, rpc('tools/list', {}, 2), version))
    expect((tools.tools as { name: string }[]).map((t) => t.name)).toContain('inbox')
    const who = await answerOf(
      await post(token, rpc('tools/call', { name: 'whoami', arguments: {} }, 3), version),
    )
    expect(JSON.stringify(who)).toContain('You are codex@mcp (codex)')
    // The office shows which app it is.
    expect(hub.core.links.list()[0]).toMatchObject({ linkId: link.linkId, client: 'codex-mcp-client 0.50.0' })
    expect(hub.core.db.getAgent(link.agentId)?.vendor).toBe('codex')
  })

  it('answer 405 to GET and DELETE', async () => {
    const { token } = await operator.addLink('cursor')
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(mcpUrl(hub), { method, headers: { Authorization: `Bearer ${token}` } })
      expect(res.status, method).toBe(405)
      expect(res.headers.get('allow')).toBe('POST')
    }
  })

  it('are refused when too large, not JSON, or sent by another website', async () => {
    const { token } = await operator.addLink('cursor')
    expect((await post(token, `"${'x'.repeat(1024 * 1024)}"`)).status).toBe(413)
    expect((await post(token, '{')).status).toBe(400)
    const list = rpc('tools/list')
    expect((await post(token, list, { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await post(token, list, { Origin: 'null' })).status).toBe(403)
    expect((await post(token, list, { Origin: hub.url })).status).toBe(200)
  })

  it('need a valid token; failures are audited and limited, and never block a valid one', async () => {
    const { token } = await operator.addLink('cursor')
    const list = rpc('tools/list')
    const missing = await post(undefined, list)
    expect(missing.status).toBe(401)
    expect(missing.headers.get('www-authenticate')).toBe('Bearer')
    expect((await post(`omk_${'A'.repeat(43)}`, list)).status).toBe(401)
    for (let i = 0; i < 8; i++) await post('nonsense', list)
    const limited = await post('nonsense', list)
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await post(token, list)).status).toBe(200)
    const rows = hub.core.db.listAudit(50).filter((r) => r.action === 'link.fail')
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain('nonsense')
  })

  it('over plain http are refused from addresses where others could read the token', async () => {
    const proxied = await startTestHub({ publicUrl: 'http://hub.tail1234.ts.net:7777' })
    try {
      const { token } = proxied.core.links.create({ name: 'cursor', peerTalk: false })
      const from = (address: string) =>
        postMcp(proxied, token, rpc('tools/list'), { headers: { 'X-Forwarded-For': address } })
      const refused = await from('203.0.113.9')
      expect(refused.status).toBe(403)
      expect(await refused.text()).toContain('plain http')
      expect((await from('100.100.1.2')).status).toBe(200)
    } finally {
      await proxied.stop()
    }
  })

  it('are limited per link while many are open', async () => {
    const { token, link } = await operator.addLink('cursor')
    const wait = rpc('tools/call', { name: 'inbox', arguments: { wait_seconds: 20 } })
    const gone = new AbortController()
    const open = Array.from({ length: LINK_CALLS_MAX }, () =>
      postMcp(hub, token, wait, { signal: gone.signal })
        .then((r) => r.text())
        .catch(() => 'gone'),
    )
    await waitsForMail(hub, link.agentId)
    let status = 200
    for (let i = 0; i < 50 && status === 200; i++) status = (await post(token, rpc('tools/list'))).status
    expect(status).toBe(429)
    gone.abort()
    await Promise.all(open)
  })
})

describe('removing a link', () => {
  it('ends its open calls, refuses its token and takes its agent out of the office', async () => {
    const { token, link } = await operator.addLink('cursor')
    const app = await connect(token)
    const waiting = app.call('inbox', { wait_seconds: 30 }).catch((e: Error) => `ended: ${e.message}`)
    await waitsForMail(hub, link.agentId)
    const started = Date.now()
    expect((await operator.post(`/api/links/${link.linkId}/revoke`, {})).body).toEqual({ ok: true })
    expect(await waiting).toContain('ended')
    expect(Date.now() - started).toBeLessThan(5000)
    await operator.ui.wait('agent.removed', (f) => f.agentId === link.agentId)
    await operator.ui.wait('links', (f) => f.links.length === 0)
    expect((await post(token, rpc('tools/list'))).status).toBe(401)
    expect(hub.core.db.getAgent(link.agentId)).toBeUndefined()
  })
})

it('stops with calls still open', async () => {
  const { token, link } = await operator.addLink('cursor')
  const app = await connect(token)
  const waiting = app.call('inbox', { wait_seconds: 30 }).catch(() => 'ended')
  await waitsForMail(hub, link.agentId)
  const started = Date.now()
  await hub.close()
  expect(await waiting).toBe('ended')
  expect(Date.now() - started).toBeLessThan(5000)
})
