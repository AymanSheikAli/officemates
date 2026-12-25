import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { type DemoHandle, startDemo } from '../../src/demo'
import { isOfficematesError } from '../../src/shared/errors'
import { silentLogger } from '../../src/shared/log'
import {
  type HubToUiFrame,
  HubToUiFrameSchema,
  NO_PAGE_KEY,
  PAGE_KEY_HEADER,
  TEAM_ROOM_ID,
  UI_PROTOCOL,
  type UiToHubFrame,
} from '../../src/shared/protocol'
import { assertValidOpenApi, type Obj } from './checks'
import { readYaml } from './yaml-reader'

type Snapshot = Extract<HubToUiFrame, { t: 'snapshot' }>
type Frame<K extends HubToUiFrame['t']> = Extract<HubToUiFrame, { t: K }>

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const HANDLES = [
  'backend@frankfurt-api',
  'db-migrator@frankfurt-api',
  'designer@macbook-pro',
  'frontend@macbook-pro',
  'reviewer@ci-runner',
]

/** What a signed-in browser sends with every request. */
interface SignedIn {
  cookie: string
  [PAGE_KEY_HEADER]: string
}

async function login(demo: DemoHandle): Promise<SignedIn> {
  const token = decodeURIComponent(new URL(demo.loginUrl).hash.replace(/^#t=/, ''))
  const res = await fetch(new URL('/api/login', demo.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: demo.url, [PAGE_KEY_HEADER]: NO_PAGE_KEY },
    body: JSON.stringify({ token }),
  })
  expect(res.status).toBe(200)
  const cookie = res.headers.getSetCookie()[0]?.split(';')[0] ?? ''
  expect(cookie).toMatch(/^om_session=/)
  const { pageKey } = (await res.json()) as { pageKey: string }
  return { cookie, [PAGE_KEY_HEADER]: pageKey }
}

/** An operator browser tab: a session + same-origin WebSocket, every frame validated against the protocol. */
class Ui {
  readonly frames: HubToUiFrame[] = []
  readonly invalid: string[] = []
  private readonly waiters = new Set<() => void>()

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const parsed = HubToUiFrameSchema.safeParse(JSON.parse(data.toString()))
      if (!parsed.success) {
        this.invalid.push(JSON.stringify(parsed.error.issues.slice(0, 2)))
        return
      }
      this.frames.push(parsed.data)
      for (const w of [...this.waiters]) w()
    })
  }

  static open(demo: DemoHandle, session?: SignedIn, origin: string = demo.url): Promise<Ui> {
    const protocols = session ? [UI_PROTOCOL, session[PAGE_KEY_HEADER]] : []
    const ws = new WebSocket(`${demo.url.replace(/^http/, 'ws')}/ws/ui`, protocols, {
      headers: session ? { cookie: session.cookie } : {},
      origin,
    })
    return new Promise((resolve, reject) => {
      ws.once('open', () => resolve(new Ui(ws)))
      ws.once('unexpected-response', (_req, res) =>
        reject(new Error(`ui upgrade refused: ${res.statusCode}`)),
      )
      ws.once('error', reject)
    })
  }

  get snapshot(): Snapshot | undefined {
    return this.frames.find((f): f is Snapshot => f.t === 'snapshot')
  }

  of<K extends HubToUiFrame['t']>(t: K): Frame<K>[] {
    return this.frames.filter((f): f is Frame<K> => f.t === t)
  }

  /** Resolves with the first non-undefined result of `pick` over frames seen from index `from` on. */
  wait<T>(pick: (f: HubToUiFrame) => T | undefined, timeoutMs: number, what: string, from = 0): Promise<T> {
    return new Promise((resolve, reject) => {
      let scanned = from
      const check = () => {
        for (; scanned < this.frames.length; scanned++) {
          const hit = pick(this.frames[scanned] as HubToUiFrame)
          if (hit !== undefined) {
            done()
            resolve(hit)
            return
          }
        }
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error(`timed out waiting for ${what}`))
      }, timeoutMs)
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(check)
      }
      this.waiters.add(check)
      check()
    })
  }

  send(frame: UiToHubFrame): void {
    this.ws.send(JSON.stringify(frame))
  }

  close(): void {
    this.ws.close()
  }
}

/** Fresh snapshots until `ok` holds: what a browser sees when it opens the page at that moment. */
async function snapshotWhen(
  demo: DemoHandle,
  session: SignedIn,
  ok: (s: Snapshot) => boolean,
  timeoutMs: number,
): Promise<Snapshot> {
  const start = Date.now()
  for (;;) {
    const ui = await Ui.open(demo, session)
    const snap = await ui.wait((f) => (f.t === 'snapshot' ? f : undefined), 3_000, 'snapshot')
    ui.close()
    if (ok(snap)) return snap
    if (Date.now() - start > timeoutMs) throw new Error('the demo did not reach the expected state in time')
    await sleep(250)
  }
}

const agentMessages = (ui: Ui, from = 0) =>
  ui.frames
    .slice(from)
    .filter((f): f is Frame<'message'> => f.t === 'message' && f.message.from.kind === 'agent')

describe('demo office in fast mode, against the real hub', () => {
  let demo: DemoHandle
  let browser: SignedIn
  let live: Ui

  beforeAll(async () => {
    demo = await startDemo({ port: 0, fast: true, seed: 20_261_112, logger: silentLogger })
    browser = await login(demo)
    live = await Ui.open(demo, browser)
  })

  afterAll(async () => {
    live?.close()
    await demo?.close()
  })

  it('hands out a 127.0.0.1 login link with the admin token in the fragment', async () => {
    expect(demo.seed).toBe(20_261_112)
    expect(demo.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(demo.loginUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/login#t=[A-Za-z0-9_%-]{20,}$/)
    expect(new URL(demo.loginUrl).origin).toBe(demo.url)
    const session = (await (
      await fetch(new URL('/api/session', demo.url), { headers: { ...browser } })
    ).json()) as Obj
    expect(session).toMatchObject({ authenticated: true, demo: true, hub: { name: 'Demo office' } })
  })

  it('refuses the operator socket without the session cookie or from another origin', async () => {
    await expect(Ui.open(demo)).rejects.toThrow(/401/)
    await expect(Ui.open(demo, browser, 'http://evil.example')).rejects.toThrow(/403/)
  })

  it('fills the office within seconds: 3 machines, 5 agents, a meeting, messages, an artifact, an approval', async () => {
    const snap = await snapshotWhen(
      demo,
      browser,
      (s) =>
        s.meetings.length > 0 &&
        s.approvals.length > 0 &&
        s.artifacts.some((a) => a.name === 'orders.openapi.yaml' && a.version >= 2) &&
        s.messages.some((m) => m.type === 'answer'),
      20_000,
    )
    expect(snap.demo).toBe(true)
    expect(snap.machines.map((m) => m.name)).toEqual(['macbook-pro', 'frankfurt-api', 'ci-runner'])
    for (const m of snap.machines) {
      expect(m).toMatchObject({ status: 'approved', online: true })
      expect(m.fingerprint).toMatch(/^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/)
    }
    expect(snap.agents.map((a) => a.handle).sort()).toEqual(HANDLES)
    expect(snap.agents.every((a) => a.online && a.status.state !== 'offline')).toBe(true)
    expect(new Set(snap.agents.map((a) => a.vendor))).toEqual(new Set(['claude-code', 'codex']))
    expect(new Set(snap.agents.map((a) => a.mode))).toEqual(new Set(['interactive', 'resident']))
    const seats = (machine: string) =>
      snap.agents
        .filter((a) => a.handle.endsWith(`@${machine}`))
        .map((a) => a.seat)
        .sort()
    expect(seats('macbook-pro')).toEqual([0, 1])
    expect(seats('frankfurt-api')).toEqual([0, 1])

    const meeting = snap.meetings.find((m) => m.topic === 'Orders API: money and currency')
    expect(meeting).toBeDefined()
    expect(meeting?.members.map((m) => m.kind).every((k) => k === 'agent')).toBe(true)
    expect(meeting?.members.length).toBeGreaterThanOrEqual(3)

    const types = new Set(snap.messages.map((m) => m.type))
    for (const t of ['ask', 'answer', 'chat', 'artifact', 'system'] as const) expect(types).toContain(t)
    const ask = snap.messages.find((m) => m.type === 'ask' && m.to.kind === 'agent')
    expect(ask).toMatchObject({ fromLabel: 'frontend@macbook-pro', toLabel: 'backend@frankfurt-api' })
    const answer = snap.messages.find((m) => m.type === 'answer' && m.replyTo === ask?.id)
    expect(answer?.fromLabel).toBe('backend@frankfurt-api')
    const inMeeting = snap.messages.filter((m) => m.roomTopic === 'Orders API: money and currency')
    expect(inMeeting.some((m) => m.text.includes('[DECISION]'))).toBe(true)
    expect(inMeeting.some((m) => m.text.includes('[TODO]'))).toBe(true)
    expect(
      new Set(inMeeting.filter((m) => m.from.kind === 'agent').map((m) => m.fromLabel)).size,
    ).toBeGreaterThan(1)

    const v2 = snap.artifacts.find((a) => a.name === 'orders.openapi.yaml' && a.version === 2)
    expect(v2).toMatchObject({ mime: 'application/yaml', roomId: meeting?.meetingId })
    expect(
      snap.artifacts.find((a) => a.name === 'orders.openapi.yaml' && a.version === 1)?.roomId,
    ).toBeUndefined()

    const approval = snap.approvals[0]
    expect(approval?.summary).toContain('ALTER TABLE orders ADD COLUMN currency')
    expect(approval?.kind).toBe('blocking')
    expect(approval?.reasons.join(' ')).toContain('backend@frankfurt-api')

    expect(snap.stats.machinesOnline).toBe(3)
    expect(snap.stats.agentsOnline).toBe(5)
    expect(snap.stats.tokensToday).toBeGreaterThan(0)

    // The contract is real OpenAPI, served by the hub like any other artifact.
    const res = await fetch(new URL('/api/artifacts/orders.openapi.yaml?version=2', demo.url), {
      headers: { ...browser },
    })
    const body = (await res.json()) as { content: string }
    const doc = readYaml(body.content) as Obj
    assertValidOpenApi(doc)
    expect(((doc.components as Obj).schemas as Obj).Money).toBeDefined()
  })

  it('auto-approves after the window and says so', async () => {
    const decided = await live.wait(
      (f) => (f.t === 'approval.update' && f.approval.status !== 'pending' ? f.approval : undefined),
      20_000,
      'approval decision',
    )
    expect(decided.status).toBe('allowed')
    // Fast mode keeps a 2 s operator window (8 s in real time).
    expect(decided.decidedAt! - decided.createdAt).toBeGreaterThanOrEqual(1_900)
    await live.wait(
      (f) => (f.t === 'toast' && f.text.startsWith('The demo allowed') ? f : undefined),
      5_000,
      'autopilot toast',
    )
    await live.wait(
      (f) => (f.t === 'message' && f.message.text.startsWith('[RESULT]') ? f : undefined),
      10_000,
      'result after the approval',
    )
  })

  it('ends the meeting with a summary, exports minutes, and goes back to work', async () => {
    const ended = await live.wait(
      (f) => (f.t === 'meeting.update' && f.meeting.status === 'ended' ? f.meeting : undefined),
      20_000,
      'meeting end',
    )
    expect(ended.endReason).toBe('ended')
    expect(ended.summary?.length ?? 0).toBeGreaterThan(40)
    const at = live.frames.length
    const res = await fetch(new URL(`/api/meetings/${ended.meetingId}/export`, demo.url), {
      headers: { ...browser },
    })
    const minutes = await res.text()
    expect(minutes).toContain('## Summary')
    // Agent text cannot become a link or a heading in the exported Markdown, so its brackets are escaped.
    expect(minutes).toContain('\\[DECISION\\]')
    // Back to work: statuses with real commands and files after the meeting.
    const work = await live.wait(
      (f) =>
        f.t === 'agent.status' && f.status.state === 'working' && f.status.activity ? f.status : undefined,
      10_000,
      'work after the meeting',
      at,
    )
    expect(work.activity?.label.length).toBeGreaterThan(3)
    const kinds = new Set(live.of('agent.status').map((f) => f.status.activity?.kind))
    for (const k of ['bash', 'edit', 'read', 'message']) expect(kinds).toContain(k)
    expect(live.of('agent.status').some((f) => f.status.state === 'waiting')).toBe(true)
  })

  it('answers the operator in a meeting', async () => {
    const at = live.frames.length
    const meeting = await live.wait(
      (f) => (f.t === 'meeting.update' && f.meeting.status === 'active' ? f.meeting : undefined),
      30_000,
      'a new meeting',
      at,
    )
    live.send({
      t: 'operator.say',
      to: { kind: 'room', roomId: meeting.meetingId },
      text: 'Keep the rollout behind a feature flag please.',
    })
    const reply = await live.wait(
      (f) =>
        f.t === 'message' && f.message.from.kind === 'agent' && f.message.text.includes('feature flag')
          ? f.message
          : undefined,
      10_000,
      'a reply to the operator',
      at,
    )
    expect(reply.to).toEqual({ kind: 'room', roomId: meeting.meetingId })
  })

  it('answers the operator in the team chat: the agents that were picked, and nobody else', async () => {
    const id = (handle: string) => live.snapshot?.agents.find((a) => a.handle === handle)?.agentId ?? ''
    const picked = [id('designer@macbook-pro'), id('reviewer@ci-runner')]
    const at = live.frames.length
    live.send({
      t: 'operator.say',
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      recipients: picked,
      text: 'What are you working on?',
    })
    const mine = await live.wait(
      (f) => (f.t === 'message' && f.message.text === 'What are you working on?' ? f.message : undefined),
      5_000,
      'the message itself',
      at,
    )
    const answers = () =>
      live.frames
        .slice(at)
        .flatMap((f) => (f.t === 'message' && f.message.replyTo === mine.id ? [f.message] : []))
    await expect.poll(() => answers().length, { timeout: 10_000 }).toBe(2)
    await sleep(500)
    expect(
      answers()
        .map((m) => m.fromLabel)
        .sort(),
    ).toEqual(['designer@macbook-pro', 'reviewer@ci-runner'])
    for (const m of answers()) {
      expect(m).toMatchObject({ type: 'answer', to: { kind: 'room', roomId: TEAM_ROOM_ID } })
      expect(m.text).toMatch(/^I /)
    }
  })

  it('hands over the file of a meeting, and shows a command and its explanation apart', async () => {
    const file = await live.wait(
      (f) =>
        f.t === 'message' &&
        f.message.artifact &&
        'roomId' in f.message.to &&
        f.message.to.roomId === TEAM_ROOM_ID
          ? f.message
          : undefined,
      30_000,
      'a file in the team chat',
    )
    expect(file.text).toMatch(/^The result of ".+" is ready to look at\.$/)
    const [first] = live.of('approval.update')
    const names = first?.approval.fields?.map((x) => x.name)
    expect(names).toEqual(['command', 'description'])
    expect(first?.approval.fields?.[0]?.value).not.toContain('\n')
    expect(first?.approval.complete).toBe(true)
  })

  it('holds every agent message while the operator pauses the office', async () => {
    live.send({ t: 'control', action: 'pause' })
    await live.wait((f) => (f.t === 'policy' && f.policy.paused ? f : undefined), 3_000, 'pause')
    await sleep(400)
    const at = live.frames.length
    await sleep(1_500)
    expect(agentMessages(live, at)).toEqual([])
    live.send({ t: 'control', action: 'resume' })
    await live.wait(
      (f) => (f.t === 'message' && f.message.from.kind === 'agent' ? f : undefined),
      15_000,
      'agent messages after resume',
      at,
    )
  })

  it('keeps the story going when the operator ends a meeting early', async () => {
    const at = live.frames.length
    const meeting = await live.wait(
      (f) => (f.t === 'meeting.update' && f.meeting.status === 'active' ? f.meeting : undefined),
      30_000,
      'a meeting to end',
      at,
    )
    live.send({ t: 'meeting.end', meetingId: meeting.meetingId })
    const ended = await live.wait(
      (f) =>
        f.t === 'meeting.update' && f.meeting.meetingId === meeting.meetingId && f.meeting.status === 'ended'
          ? f.meeting
          : undefined,
      5_000,
      'operator end',
      at,
    )
    expect(ended.endReason).toBe('operator')
    const next = await live.wait(
      (f) =>
        f.t === 'meeting.update' && f.meeting.status === 'active' && f.meeting.meetingId !== meeting.meetingId
          ? f.meeting
          : undefined,
      30_000,
      'the next meeting',
      at,
    )
    expect(next.topic.length).toBeGreaterThan(0)
  })

  it('only ever sent frames that match the protocol', () => {
    expect(live.invalid).toEqual([])
  })
})

describe('demo approvals with an operator watching', () => {
  it('lets the operator decide first, and the story follows the decision', async () => {
    const demo = await startDemo({ port: 0, fast: true, seed: 7, logger: silentLogger })
    try {
      const ui = await Ui.open(demo, await login(demo))
      const pending = await ui.wait(
        (f) => (f.t === 'approval.update' && f.approval.status === 'pending' ? f.approval : undefined),
        20_000,
        'pending approval',
      )
      ui.send({ t: 'approval.decide', approvalId: pending.approvalId, decision: 'deny' })
      const decided = await ui.wait(
        (f) =>
          f.t === 'approval.update' &&
          f.approval.approvalId === pending.approvalId &&
          f.approval.status !== 'pending'
            ? f.approval
            : undefined,
        5_000,
        'decision',
      )
      expect(decided.status).toBe('denied')
      const after = ui.frames.length
      const reaction = await ui.wait(
        (f) =>
          f.t === 'message' && f.message.fromLabel === 'db-migrator@frankfurt-api' ? f.message : undefined,
        10_000,
        'reaction to the refusal',
        after,
      )
      expect(reaction.text).toMatch(/was declined/)
      expect(reaction.text).not.toMatch(/^\[RESULT\]/)
      const ended = await ui.wait(
        (f) => (f.t === 'meeting.update' && f.meeting.status === 'ended' ? f.meeting : undefined),
        10_000,
        'meeting end',
        after,
      )
      expect(ended.summary).toMatch(/was declined/)
      expect(ui.of('toast').some((t) => t.text.startsWith('The demo allowed'))).toBe(false)
      ui.close()
    } finally {
      await demo.close()
    }
    await expect(fetch(new URL('/healthz', demo.url))).rejects.toThrow()
  })
})

/** Runs `fn` with os.tmpdir() pointed at a private folder, so the demo's data dir can be checked exactly. */
async function withPrivateTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'om-demo-tmp-'))
  const saved = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    await fn(dir)
  } finally {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
    rmSync(dir, { recursive: true, force: true })
  }
}

function hold(port: number): Promise<Server | undefined> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(undefined))
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

const release = (server: Server | undefined) =>
  new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))

describe('demo hub port', () => {
  it('falls back to a free port when 7777 is taken, and cleans up after itself', async () => {
    await withPrivateTmp(async (dir) => {
      // We hold 7777 now, or something else already does: either way the default is taken.
      const blocker = await hold(7777)
      try {
        const demo = await startDemo({ fast: true, logger: silentLogger })
        try {
          if (blocker) expect(demo.url).not.toMatch(/:7777$/)
          expect(readdirSync(dir).filter((n) => n.startsWith('officemates-demo-'))).toHaveLength(1)
        } finally {
          await demo.close()
        }
      } finally {
        await release(blocker)
      }
      expect(readdirSync(dir)).toEqual([])
    })
  })

  it('fails cleanly when an explicit port is taken', async () => {
    await withPrivateTmp(async (dir) => {
      const blocker = await hold(0)
      const address = blocker?.address()
      const port = typeof address === 'object' && address ? address.port : 0
      try {
        const err = await startDemo({ port, fast: true, logger: silentLogger }).catch((e: unknown) => e)
        expect(isOfficematesError(err) && err.code).toBe('unavailable')
      } finally {
        await release(blocker)
      }
      expect(readdirSync(dir)).toEqual([])
    })
  })
})
