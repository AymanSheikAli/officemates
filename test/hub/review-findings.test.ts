import { randomBytes } from 'node:crypto'
import { connect as netConnect, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { localDayKey } from '../../src/hub/core'
import { type AgentRow, dbPath, type RoomRow } from '../../src/hub/db'
import { databaseClass } from '../../src/hub/sqlite'
import { canonicalJson } from '../../src/shared/canonical'
import { sha256Hex, signBytes, signObject } from '../../src/shared/crypto'
import { newAgentId, newApprovalId, newMessageId, newRoomId } from '../../src/shared/ids'
import { LIMITS } from '../../src/shared/limits'
import {
  type AgentInfo,
  type ArtifactMeta,
  artifactSigningPayload,
  type Envelope,
  type Meeting,
} from '../../src/shared/protocol'
import {
  api,
  authedRawSocket,
  closeCode,
  login,
  rawDeviceSocket,
  sleep,
  startTestHub,
  TestDevice,
  type TestHub,
  UiClient,
  waitFor,
} from './helpers'

// Regression tests for the hub security review (resource exhaustion, audit chain). Each test failed before
// its fix.

let hub: TestHub | undefined
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  await hub?.stop()
  hub = undefined
})

async function freshHub(opts: Parameters<typeof startTestHub>[0] = {}): Promise<TestHub> {
  hub = await startTestHub(opts)
  return hub
}

/** A hub behind a proxy: it takes the client address from X-Forwarded-For, as behind the bundled Caddy. */
const PROXIED = { publicUrl: 'https://office.example.com' }

async function device(h: TestHub, name: string): Promise<TestDevice> {
  const d = await TestDevice.online(h, name)
  cleanups.push(() => d.disconnect())
  return d
}

const CTRL = '\u0001'

/** An agent row written straight into the database, as an older hub (without input checks) could have. */
function legacyAgent(h: TestHub, deviceId: string, seat: number, heavy: string): AgentRow {
  const now = Date.now()
  const row: AgentRow = {
    id: newAgentId(),
    deviceId,
    name: `legacy-${seat}`,
    role: heavy.repeat(200),
    vendor: 'claude-code',
    mode: 'interactive',
    cwd: heavy.repeat(1024),
    project: heavy.repeat(200),
    model: heavy.repeat(100),
    tools: true,
    seat,
    level: null,
    createdAt: now,
    lastSeenAt: now,
    online: false,
    status: { state: 'offline', since: now },
  }
  h.core.db.upsertAgent(row)
  return row
}

function legacyMeeting(h: TestHub, creator: AgentRow, heavy: string): RoomRow {
  const now = Date.now()
  const room: RoomRow = {
    id: newRoomId(now),
    kind: 'meeting',
    dmKey: null,
    topic: heavy.repeat(120),
    agenda: heavy.repeat(2000),
    createdBy: { kind: 'agent', agentId: creator.id, deviceId: creator.deviceId },
    createdAt: now,
    status: 'active',
    turns: 0,
    maxTurns: 40,
    deadline: now + 30 * 60_000,
    lastMessageAt: now,
    summary: null,
    endedAt: null,
    endReason: null,
    warned: false,
    pausedAt: null,
    loopFloor: 0,
  }
  h.core.db.insertRoom(room)
  h.core.db.joinRoom(room.id, 'agent', creator.id, now)
  return room
}

function putFrame(dev: TestDevice, by: AgentInfo, name: string, content: string) {
  const payload = artifactSigningPayload({
    by: { kind: 'agent', agentId: by.agentId, deviceId: dev.deviceId },
    name,
    mime: 'text/plain',
    sha256: sha256Hex(Buffer.from(content, 'utf8')),
  })
  return {
    t: 'artifact.put' as const,
    by: by.agentId,
    name,
    mime: 'text/plain',
    content,
    sig: signBytes(dev.key, canonicalJson(payload)),
  }
}

/** Opens a device socket with extra headers; 101 when it opened, else the HTTP status of the refusal. */
function openDeviceSocket(
  h: TestHub,
  headers: Record<string, string>,
): Promise<{ status: number; ws?: WebSocket }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${h.url.replace(/^http/, 'ws')}/ws/device`, { headers })
    ws.once('open', () => resolve({ status: 101, ws }))
    ws.once('unexpected-response', (_req, res) => {
      resolve({ status: res.statusCode ?? 0 })
      ws.terminate()
    })
    ws.once('error', (e) => {
      if (ws.readyState !== WebSocket.CLOSED) reject(e)
    })
  })
}

function rawSql(h: TestHub, sql: string): void {
  const raw = new (databaseClass())(dbPath(h.dataDir))
  try {
    raw.exec('PRAGMA busy_timeout = 5000')
    raw.exec(sql)
  } finally {
    raw.close()
  }
}

describe('finding: the welcome frame outgrows the device link', () => {
  it('refuses control characters and lone surrogates in free-text fields', async () => {
    const h = await freshHub()
    const dev = await device(h, 'mal')
    await expect(dev.addAgent('ctl', { cwd: CTRL.repeat(16) })).rejects.toMatchObject({
      code: 'bad_request',
    })
    await expect(dev.addAgent('sur', { role: 'owns \ud800 things' })).rejects.toMatchObject({
      code: 'bad_request',
    })
    await expect(dev.addAgent('nl', { project: 'two\nlines' })).rejects.toMatchObject({
      code: 'bad_request',
    })
    const ok = await dev.addAgent('fine', { cwd: '/Users/zoë/src/€uro', role: 'Owns the "Orders" API' })
    await expect(
      dev.request({ t: 'meeting.start', by: ok.agentId, topic: `bell ${'\u0007'}`, invite: [] }),
    ).rejects.toMatchObject({ code: 'bad_request' })
    await expect(
      dev.request({
        t: 'meeting.start',
        by: ok.agentId,
        topic: 'C1 \u0085 control',
        invite: [],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' })
    const m = await dev.request<{ meeting: Meeting }>({
      t: 'meeting.start',
      by: ok.agentId,
      topic: 'Plan',
      agenda: '1.\tschema\n2.\tclient',
      invite: [],
    })
    expect(m.meeting.agenda).toBe('1.\tschema\n2.\tclient')
  })

  it('caps the agents one machine can register', async () => {
    const h = await freshHub()
    const dev = await device(h, 'many')
    const max = h.core.limits.agentsPerDevice
    expect(max).toBeLessThanOrEqual(64)
    const agents: AgentInfo[] = []
    for (let i = 0; i < max; i++) agents.push(await dev.addAgent(`a${i}`))
    await expect(dev.addAgent('one-too-many')).rejects.toMatchObject({ code: 'conflict' })
    // An offline agent makes room: the least recently seen one is forgotten.
    const gone = agents[3] as AgentInfo
    await dev.request({ t: 'agent.remove', agentId: gone.agentId })
    const fresh = await dev.addAgent('fresh')
    expect(fresh.name).toBe('fresh')
    expect(h.core.db.getAgent(gone.agentId)).toBeUndefined()
    expect(h.core.db.listAgentsByDevice(dev.deviceId)).toHaveLength(max)
  })

  it('caps open meetings per agent and per machine', async () => {
    const h = await freshHub()
    const dev = await device(h, 'host')
    const perAgent = h.core.limits.openMeetingsPerAgent
    const perDevice = h.core.limits.openMeetingsPerDevice
    expect(perAgent).toBeLessThanOrEqual(5)
    expect(perDevice).toBeLessThanOrEqual(20)
    const start = (by: AgentInfo, n: number) =>
      dev.request({ t: 'meeting.start', by: by.agentId, topic: `m${n}`, invite: [] })
    const a = await dev.addAgent('alpha')
    for (let i = 0; i < perAgent; i++) await start(a, i)
    await expect(start(a, 99)).rejects.toMatchObject({ code: 'conflict' })
    let started = perAgent
    for (let k = 0; started < perDevice; k++) {
      const agent = await dev.addAgent(`host${k}`)
      for (let i = 0; i < perAgent && started < perDevice; i++, started++) await start(agent, started)
    }
    const extra = await dev.addAgent('late')
    await expect(start(extra, 1000)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('keeps every hub -> device frame under the limit, however large the office is', async () => {
    const h = await freshHub()
    const owners: AgentRow[] = []
    for (let d = 0; d < 5; d++) {
      const dev = await TestDevice.paired(h, `legacy${d}`)
      for (let i = 0; i < 60; i++) owners.push(legacyAgent(h, dev.deviceId, i, CTRL))
    }
    for (let i = 0; i < 100; i++) legacyMeeting(h, owners[i] as AgentRow, CTRL)
    const victim = await TestDevice.paired(h, 'victim')
    const { ws, log } = await authedRawSocket(h, victim)
    const sizes: number[] = []
    ws.on('message', (data: Buffer) => sizes.push(data.length))
    const seenAgents = new Set<string>()
    const seenMeetings = new Set<string>()
    await waitFor(
      () => {
        for (const f of log.items) {
          if (f.t === 'welcome') {
            for (const a of f.agents as { agentId: string }[]) seenAgents.add(a.agentId)
            for (const m of f.meetings as { meetingId: string }[]) seenMeetings.add(m.meetingId)
          }
          if (f.t === 'agent.update') seenAgents.add((f.agent as { agentId: string }).agentId)
          if (f.t === 'meeting.update') seenMeetings.add((f.meeting as { meetingId: string }).meetingId)
        }
        return seenAgents.size >= 300 && seenMeetings.size >= 100
      },
      10_000,
      'every agent and meeting',
    )
    ws.close()
    const welcomeSize = Buffer.byteLength(JSON.stringify(log.items.find((f) => f.t === 'welcome')))
    expect(welcomeSize).toBeLessThan(LIMITS.FRAME_MAX)
    expect(Math.max(...sizes)).toBeLessThan(LIMITS.FRAME_MAX)
    // A real device link gets in and learns the whole office.
    const link = new TestDevice(h, 'second')
    await link.pair()
    cleanups.push(() => link.disconnect())
    await link.connect()
    expect(link.welcome).toBeDefined()
    await waitFor(
      () => {
        const ids = new Set(link.welcome?.agents.map((a) => a.agentId))
        for (const f of link.frames.items) if (f.t === 'agent.update') ids.add(f.agent.agentId)
        return ids.size >= 300
      },
      10_000,
      'agents on the device link',
    )
  })

  it('serves the largest storable artifact to other machines', async () => {
    const h = await freshHub()
    const writer = await device(h, 'writer')
    const reader = await device(h, 'reader')
    const by = await writer.addAgent('author')
    const empty = putFrame(writer, by, 'quotes.txt', '')
    const overhead = Buffer.byteLength(JSON.stringify({ ...empty, reqId: 'r9999' }))
    const content = '"'.repeat(Math.floor((LIMITS.FRAME_MAX - overhead - 8) / 2))
    const frame = putFrame(writer, by, 'quotes.txt', content)
    expect(Buffer.byteLength(JSON.stringify({ ...frame, reqId: 'r9999' }))).toBeLessThan(LIMITS.FRAME_MAX)
    await writer.request<{ artifact: ArtifactMeta }>(frame)
    const got = await reader.request<{ content: string }>({ t: 'artifact.get', name: 'quotes.txt' })
    expect(got.content.length).toBe(content.length)
    expect(reader.connected).toBe(true)
  })
})

describe('finding: one usage frame breaks the operator console', () => {
  it('refuses absurd usage deltas, and the operator still gets a snapshot', async () => {
    const h = await freshHub()
    const dev = await device(h, 'counter')
    const a = await dev.addAgent('busy')
    const max = Number.MAX_SAFE_INTEGER
    dev.send({
      t: 'usage',
      agentId: a.agentId,
      delta: { input: max, output: max, cacheRead: max, cacheWrite: max },
    })
    dev.send({ t: 'usage', agentId: a.agentId, delta: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 } })
    await waitFor(() => h.core.db.usageForDay(localDayKey(Date.now())).get(a.agentId), 3000, 'usage row')
    const cookie = await login(h)
    const ui = await UiClient.connect(h, cookie)
    cleanups.push(() => ui.close())
    const snap = await ui.wait('snapshot')
    expect(snap.stats.tokensToday).toBe(12)
  })

  it('a database that already holds huge counters does not take the console down', async () => {
    const h = await freshHub()
    const dev = await device(h, 'old')
    const a = await dev.addAgent('busy')
    const b = await dev.addAgent('busier')
    const day = localDayKey(Date.now())
    rawSql(
      h,
      `INSERT INTO usage (day, agent_id, input, output, cache_read, cache_write) VALUES
        ('${day}', '${a.agentId}', 9000000000000000000, 9000000000000000000, 0, 0),
        ('${day}', '${b.agentId}', 9000000000000000000, 0, 0, 0)`,
    )
    const cookie = await login(h)
    const ui = await UiClient.connect(h, cookie)
    cleanups.push(() => ui.close())
    const snap = await ui.wait('snapshot')
    expect(Number.isSafeInteger(snap.stats.tokensToday)).toBe(true)
    expect(snap.agents.find((x) => x.agentId === a.agentId)).toBeDefined()
    expect(() => h.core.stats(Date.now())).not.toThrow()
    // New usage still adds up without overflowing.
    dev.send({ t: 'usage', agentId: a.agentId, delta: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } })
    await sleep(100)
    expect(() => h.core.snapshot()).not.toThrow()
  })
})

describe('finding: anonymous pre-auth device sockets', () => {
  it('limits unauthenticated sockets per client address', async () => {
    const h = await freshHub(PROXIED)
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) {
      const r = await openDeviceSocket(h, { 'x-forwarded-for': '203.0.113.7' })
      statuses.push(r.status)
      if (r.ws) {
        const ws = r.ws
        cleanups.push(() => ws.terminate())
      }
    }
    const opened = statuses.filter((s) => s === 101).length
    expect(opened).toBeGreaterThan(0)
    expect(opened).toBeLessThanOrEqual(8)
    // Another address still gets in.
    const other = await openDeviceSocket(h, { 'x-forwarded-for': '198.51.100.20' })
    expect(other.status).toBe(101)
    other.ws?.terminate()
    const dev = await device(h, 'legit')
    expect(dev.connected).toBe(true)
  })

  it('rate-limits device socket attempts per client address', async () => {
    const h = await freshHub(PROXIED)
    let refused = 0
    for (let i = 0; i < 160 && refused === 0; i++) {
      const r = await openDeviceSocket(h, { 'x-forwarded-for': '198.51.100.9' })
      if (r.ws) r.ws.terminate()
      else refused++
    }
    expect(refused).toBeGreaterThan(0)
  })

  it('drops a pre-auth socket that streams a large frame instead of buffering it', async () => {
    const h = await freshHub()
    const url = new URL(h.url)
    const sock: Socket = netConnect({ host: url.hostname, port: Number(url.port) })
    cleanups.push(() => {
      sock.destroy()
    })
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', () => resolve())
      sock.once('error', reject)
    })
    const key = randomBytes(16).toString('base64')
    sock.write(
      [
        'GET /ws/device HTTP/1.1',
        `Host: ${url.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    )
    let response = ''
    await waitFor(
      () => {
        const chunk = sock.read() as Buffer | null
        if (chunk) response += chunk.toString('latin1')
        return response.includes('\r\n\r\n')
      },
      3000,
      'upgrade response',
    )
    expect(response.startsWith('HTTP/1.1 101')).toBe(true)
    let closed = false
    sock.on('close', () => {
      closed = true
    })
    sock.on('data', () => {})
    // A text frame that announces 2 MB - 1 bytes; send 256 KB of it, then stall.
    const len = LIMITS.FRAME_MAX - 1
    const header = Buffer.alloc(14)
    header[0] = 0x81
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    randomBytes(4).copy(header, 10)
    sock.write(header)
    for (let i = 0; i < 16; i++) sock.write(Buffer.alloc(16 * 1024, 0x61))
    await waitFor(() => closed, 2500, 'the hub to drop the socket')
  })

  it('times out a silent pre-auth socket quickly', async () => {
    const h = await freshHub()
    expect(h.core.authTimeoutMs).toBeLessThanOrEqual(5000)
    h.core.authTimeoutMs = 200
    const { ws } = await rawDeviceSocket(h)
    expect(await closeCode(ws, 2000)).toBe(4408)
  })
})

describe('finding: a large redelivery backlog disconnects the machine forever', () => {
  function storeBacklog(h: TestHub, from: TestDevice, sender: AgentInfo, to: AgentInfo, n: number) {
    const now = Date.now()
    const text = '"'.repeat(LIMITS.TEXT_MAX)
    h.core.db.tx(() => {
      for (let i = 0; i < n; i++) {
        const unsigned = {
          v: 1 as const,
          id: newMessageId(now + i),
          ts: now,
          from: { kind: 'agent' as const, agentId: sender.agentId, deviceId: from.deviceId },
          to: { kind: 'agent' as const, agentId: to.agentId },
          type: 'chat' as const,
          text,
        }
        const env: Envelope = { ...unsigned, sig: signObject(from.key, unsigned) }
        h.core.db.insertMessage(env, null, now + i)
        h.core.db.insertDelivery(env.id, { id: to.agentId, deviceId: to.deviceId }, now + i, false)
      }
    })
  }

  it('drains a backlog of tens of megabytes without dropping the machine', async () => {
    const h = await freshHub()
    const sender = await device(h, 'chatty')
    const victim = await device(h, 'away')
    const from = await sender.addAgent('talker')
    const to = await victim.addAgent('listener')
    await victim.disconnect()
    storeBacklog(h, sender, from, to, 640)
    const counts = new Map<string, number>()
    let lastAckAt = 0
    victim.frames.clear()
    await victim.connect()
    const acked = new Set<string>()
    await waitFor(
      () => {
        for (const f of victim.delivered()) counts.set(f.envelope.id, (counts.get(f.envelope.id) ?? 0) + 1)
        const fresh = [...counts.keys()].filter((id) => !acked.has(id))
        if (fresh.length > 0 && victim.connected) {
          for (let i = 0; i < fresh.length; i += 500) victim.ack(fresh.slice(i, i + 500))
          for (const id of fresh) acked.add(id)
          lastAckAt = Date.now()
        }
        victim.frames.clear()
        return acked.size >= 640 || !victim.connected
      },
      20_000,
      'the whole backlog',
    )
    expect(victim.connected).toBe(true)
    expect(acked.size).toBe(640)
    expect(Math.max(...counts.values())).toBe(1)
    expect(lastAckAt).toBeGreaterThan(0)
    await waitFor(
      () => h.core.db.listUndelivered(victim.deviceId, { onlyUnsent: false }).length === 0,
      5000,
      'acks on the hub',
    )
  })

  it('caps what queues up for one agent and tells the operator', async () => {
    const h = await freshHub()
    const victim = await device(h, 'offline')
    const to = await victim.addAgent('sleepy')
    await victim.disconnect()
    const cap = h.core.limits.queuedPerAgent
    expect(cap).toBeLessThanOrEqual(1000)
    const cookie = await login(h)
    const ui = await UiClient.connect(h, cookie)
    cleanups.push(() => ui.close())
    await ui.wait('snapshot')
    for (let i = 0; i < cap + 25; i++) {
      h.core.messaging.operatorSay({ kind: 'agent', agentId: to.agentId }, `note ${i}`, Date.now())
    }
    expect(h.core.db.listUndelivered(victim.deviceId, { onlyUnsent: false }).length).toBe(cap)
    await ui.wait('toast', (t) => /queue/i.test(t.text))
    // The agent finds a notice among what it gets once it is back.
    const pending = h.core.db.listUndelivered(victim.deviceId, { onlyUnsent: false })
    expect(pending.some((m) => m.envelope.type === 'system' && /given up unread/.test(m.envelope.text))).toBe(
      true,
    )
  })

  it('lets the operator clear a machine queue', async () => {
    const h = await freshHub()
    const victim = await device(h, 'stuck')
    const to = await victim.addAgent('stuck-agent')
    await victim.disconnect()
    for (let i = 0; i < 5; i++)
      h.core.messaging.operatorSay({ kind: 'agent', agentId: to.agentId }, `n${i}`, Date.now())
    const cookie = await login(h)
    const res = await api<{ cleared: number }>(h, `/api/machines/${victim.deviceId}/clear-queue`, {
      method: 'POST',
      body: {},
      cookie,
    })
    expect(res.status).toBe(200)
    expect(res.body.cleared).toBe(5)
    expect(h.core.db.listUndelivered(victim.deviceId, { onlyUnsent: false })).toHaveLength(0)
  })
})

describe('finding: per-machine budgets and retention', () => {
  it('counts messages per machine, not only per agent', async () => {
    const h = await freshHub()
    const src = await device(h, 'swarm')
    const dst = await device(h, 'target')
    const target = await dst.addAgent('target')
    const budget = h.core.limits.deviceMessagesPerMinute
    const perAgent = h.core.policy.settings.rate.perAgentPerMinute
    let sent = 0
    let limited = 0
    for (let k = 0; limited === 0 && k < Math.ceil(budget / perAgent) + 2; k++) {
      const a = await src.addAgent(`bee${k}`)
      for (let i = 0; i < perAgent; i++) {
        try {
          await src.say(a.agentId, { kind: 'agent', agentId: target.agentId }, `bee ${k} says ${i} ${sent}`)
          sent++
        } catch (e) {
          if ((e as { code?: string }).code === 'rate_limited') limited++
          else throw e
        }
      }
    }
    expect(limited).toBeGreaterThan(0)
    expect(sent).toBeLessThanOrEqual(budget)
  })

  it('limits the bytes of message text per machine', async () => {
    const h = await freshHub()
    h.core.limits.deviceMessageBytesPerMinute = 64 * 1024
    const src = await device(h, 'wordy')
    const dst = await device(h, 'reader')
    const target = await dst.addAgent('reader')
    const a = await src.addAgent('wordy')
    const big = 'w'.repeat(LIMITS.TEXT_MAX)
    let sent = 0
    let limited = 0
    for (let i = 0; i < 6; i++) {
      try {
        await src.say(
          a.agentId,
          { kind: 'agent', agentId: target.agentId },
          `${i}${big}`.slice(0, LIMITS.TEXT_MAX),
        )
        sent++
      } catch (e) {
        if ((e as { code?: string }).code === 'rate_limited') limited++
        else throw e
      }
    }
    expect(sent).toBe(4)
    expect(limited).toBe(2)
  })

  it('limits artifact bytes per machine per minute', async () => {
    const h = await freshHub()
    const dev = await device(h, 'uploader')
    const mb = 'x'.repeat(1024 * 1024 - 16)
    const budget = h.core.limits.deviceArtifactBytesPerMinute
    let stored = 0
    let limited = 0
    for (let k = 0; k < 5 && limited === 0; k++) {
      const a = await dev.addAgent(`up${k}`)
      for (let i = 0; i < 3; i++) {
        try {
          await dev.request(putFrame(dev, a, `blob-${k}-${i}.txt`, mb))
          stored += mb.length
        } catch (e) {
          if ((e as { code?: string }).code === 'rate_limited') limited++
          else throw e
        }
      }
    }
    expect(limited).toBeGreaterThan(0)
    expect(stored).toBeLessThanOrEqual(budget)
  })

  it('enforces an artifact storage quota per machine', async () => {
    const h = await freshHub()
    h.core.limits.deviceArtifactQuota = 3 * 1024 * 1024
    const dev = await device(h, 'hoarder')
    const a = await dev.addAgent('hoard')
    const mb = 'y'.repeat(1024 * 1024)
    let t = Date.now()
    h.core.now = () => t
    for (let i = 0; i < 3; i++) await dev.request(putFrame(dev, a, `part-${i}.txt`, mb))
    t += 5 * 60_000
    await expect(dev.request(putFrame(dev, a, 'part-3.txt', mb))).rejects.toMatchObject({
      code: 'too_large',
    })
  })

  it('rate-limits approval requests per agent', async () => {
    const h = await freshHub()
    const dev = await device(h, 'asker')
    const a = await dev.addAgent('nervous')
    let limited = 0
    for (let i = 0; i < 40 && limited === 0; i++) {
      try {
        await dev.request({
          t: 'approval.request',
          approval: {
            approvalId: newApprovalId(),
            agentId: a.agentId,
            kind: 'blocking',
            tool: 'Bash',
            summary: `rm -rf build ${i}`,
            detail: '{}',
            reasons: ['deletes files'],
            expiresAt: Date.now() + 60_000,
          },
        })
      } catch (e) {
        if ((e as { code?: string }).code === 'rate_limited') limited++
        else throw e
      }
    }
    expect(limited).toBeGreaterThan(0)
  })

  it('prunes old artifact versions and old messages, and the operator can delete artifacts', async () => {
    const h = await freshHub()
    const dev = await device(h, 'writer')
    const a = await dev.addAgent('notes')
    const keep = h.core.limits.artifactVersionsKept
    for (let i = 0; i < keep + 2; i++) await dev.request(putFrame(dev, a, 'notes.md', `v${i}`))
    const old = Date.now() - h.core.limits.messageRetentionMs - 60_000
    const unsigned = {
      v: 1 as const,
      id: newMessageId(old),
      ts: old,
      from: { kind: 'operator' as const, operatorId: h.core.identity.operatorId },
      to: { kind: 'agent' as const, agentId: a.agentId },
      type: 'chat' as const,
      text: 'ancient',
    }
    const env = h.core.signEnvelope(unsigned)
    h.core.db.insertMessage(env, null, old)
    h.core.db.insertDelivery(env.id, { id: a.agentId, deviceId: dev.deviceId }, old, false)
    h.core.housekeeping(Date.now(), true)
    expect(h.core.db.getArtifact('notes.md', 1)).toBeUndefined()
    expect(h.core.db.getArtifact('notes.md', keep + 2)).toBeDefined()
    expect(h.core.db.getMessage(env.id)).toBeUndefined()
    const cookie = await login(h)
    const del = await api<{ deleted: number }>(h, '/api/artifacts/notes.md', { method: 'DELETE', cookie })
    expect(del.status).toBe(200)
    expect(del.body.deleted).toBe(keep)
    expect(h.core.db.getArtifact('notes.md')).toBeUndefined()
  })
})

describe('finding: retention of approvals and rooms', () => {
  it('deletes settled approvals and rooms without messages once they are old', async () => {
    const h = await freshHub()
    const dev = await device(h, 'old-office')
    const a = await dev.addAgent('veteran')
    const approvalId = newApprovalId()
    await dev.request({
      t: 'approval.request',
      approval: {
        approvalId,
        agentId: a.agentId,
        kind: 'terminal',
        tool: 'Bash',
        summary: 'ls',
        detail: '{}',
        reasons: [],
        expiresAt: Date.now() + 60_000,
      },
    })
    dev.send({ t: 'approval.cancel', approvalId })
    await waitFor(() => h.core.db.getApproval(approvalId)?.status === 'cancelled', 3000, 'settled')
    const m = await dev.request<{ meeting: Meeting }>({
      t: 'meeting.start',
      by: a.agentId,
      topic: 'Old',
      invite: [],
    })
    await dev.request({ t: 'meeting.end', meetingId: m.meeting.meetingId, by: a.agentId })
    const old = Date.now() - h.core.limits.messageRetentionMs - 60_000
    rawSql(h, `UPDATE approvals SET decided_at = ${old} WHERE id = '${approvalId}'`)
    rawSql(h, `UPDATE rooms SET ended_at = ${old} WHERE id = '${m.meeting.meetingId}'`)
    rawSql(h, `UPDATE messages SET received_at = ${old} WHERE room_id = '${m.meeting.meetingId}'`)
    h.core.housekeeping(Date.now(), true)
    expect(h.core.db.getApproval(approvalId)).toBeUndefined()
    expect(h.core.db.getRoom(m.meeting.meetingId)).toBeUndefined()
  })
})

describe('finding: anonymous audit growth and the cost of verifying it', () => {
  it('coalesces anonymous handshake failures from one address', async () => {
    const h = await freshHub()
    const before = h.core.db.listAudit(500).filter((r) => r.action === 'device.auth_fail').length
    for (let i = 0; i < 30; i++) {
      const { ws, challenge } = await rawDeviceSocket(h)
      const ts = Date.now()
      ws.send(
        JSON.stringify({
          t: 'auth',
          deviceId: 'd_0123456789abcdef',
          ts,
          sig: 'A'.repeat(86),
          version: 'x',
          hostname: 'x',
          platform: 'x',
        }),
      )
      expect(typeof challenge.nonce).toBe('string')
      await closeCode(ws)
    }
    const rows = h.core.db.listAudit(500).filter((r) => r.action === 'device.auth_fail')
    expect(rows.length - before).toBeLessThanOrEqual(2)
  })

  it('verifies the audit chain incrementally', async () => {
    const h = await freshHub()
    h.core.db.tx(() => {
      for (let i = 0; i < 20_000; i++)
        h.core.db.appendAudit({
          ts: Date.now(),
          actor: 'test',
          action: 'filler',
          target: null,
          detail: { i },
        })
    })
    const cookie = await login(h)
    for (let i = 0; ; i++) {
      const r = await api<{ chainOk: boolean; verified?: { complete: boolean } }>(h, '/api/audit', { cookie })
      expect(r.body.chainOk).toBe(true)
      if (r.body.verified?.complete) break
      if (i > 300) throw new Error('the audit chain was never fully verified')
      await sleep(20)
    }
    // A view hashes the new rows and one bounded slice of the old ones, not the whole chain.
    const checked = h.core.auditChain.rowsChecked
    await login(h)
    const r = await api<{ chainOk: boolean }>(h, '/api/audit', { cookie })
    expect(r.body.chainOk).toBe(true)
    expect(h.core.auditChain.rowsChecked - checked).toBeLessThanOrEqual(1_010)
  })
})

describe('finding: the audit chain cannot see truncation', () => {
  it('reports a broken chain when the newest rows disappear', async () => {
    const h = await freshHub()
    const cookie = await login(h)
    const first = await api<{ chainOk: boolean; head?: { seq: number; hash: string } }>(h, '/api/audit', {
      cookie,
    })
    expect(first.body.chainOk).toBe(true)
    expect(first.body.head?.seq).toBeGreaterThan(0)
    expect(first.body.head?.hash).toMatch(/^[0-9a-f]{64}$/)
    rawSql(h, 'DELETE FROM audit WHERE seq = (SELECT MAX(seq) FROM audit)')
    const after = await api<{ chainOk: boolean }>(h, '/api/audit', { cookie })
    expect(after.body.chainOk).toBe(false)
  })
})
