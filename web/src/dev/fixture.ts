// A simulated hub for ?fixture=1: it plays a scripted office story as real protocol frames (the same
// snapshot + deltas the hub sends) and answers operator frames and REST calls, so the UI runs with no hub.
// Deterministic: a fixed epoch, seeded ids and scripted times, which makes ?t=SECONDS screenshots exact.
// Pure and DOM-free so the unit tests can validate every frame against the shared schemas.

import {
  type Activity,
  type AgentInfo,
  type AgentStatus,
  type Approval,
  type ArtifactMeta,
  DEFAULT_POLICY,
  type HubInfo,
  type HubToUiFrame,
  type MachineInfo,
  type Meeting,
  type MeetingMember,
  type PolicyBundle,
  type Principal,
  type Stats,
  type Target,
  type UiMessage,
  type UiToHubFrame,
} from '../../../src/shared/protocol'

/** 2026-11-12 09:30 UTC: a fixed clock so screenshots never change. */
export const FIXTURE_EPOCH = Date.UTC(2026, 10, 12, 9, 30, 0)
/** Seconds per story loop. */
export const LOOP = 56

/**
 * 'story': the five-agent office story (?fixture=1). 'crowd': a busy hub for layout checks (?fixture=crowd):
 * 8 machines, 30 agents, 5 meetings (one more than there are rooms), direct messages, three blocking
 * approvals at once (one a long multi-line command), an agent waiting for input and a terminal prompt.
 */
export type Scenario = 'story' | 'crowd'

export interface TimedFrame {
  t: number
  frame: HubToUiFrame
}

const B32 = '0123456789abcdefghjkmnpqrstvwxyz'
const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function mulberry(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick(rnd: () => number, alphabet: string, n: number): string {
  let s = ''
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(rnd() * alphabet.length)]
  return s
}

function ulidAt(ms: number, rnd: () => number): string {
  let t = Math.floor(ms)
  let time = ''
  for (let i = 0; i < 10; i++) {
    time = B32[t % 32] + time
    t = Math.floor(t / 32)
  }
  return time + pick(rnd, B32, 16)
}

interface AgentDef {
  key: string
  name: string
  machine: string
  seat: number
  vendor: AgentInfo['vendor']
  role: string
  mode: AgentInfo['mode']
  cwd: string
  project: string
}

const MACHINES = [
  { key: 'macbook-pro', hostname: 'macbook-pro.local', platform: 'darwin', version: '0.1.0' },
  { key: 'frankfurt-api', hostname: 'api-fra-1', platform: 'linux', version: '0.1.0' },
  { key: 'ci-runner', hostname: 'ci-runner-07', platform: 'linux', version: '0.1.0' },
] as const

const AGENTS: AgentDef[] = [
  {
    key: 'frontend',
    name: 'frontend',
    machine: 'macbook-pro',
    seat: 0,
    vendor: 'claude-code',
    role: 'Frontend: cart and checkout pages',
    mode: 'interactive',
    cwd: '/Users/sam/shop/web',
    project: 'shop',
  },
  {
    key: 'designer',
    name: 'designer',
    machine: 'macbook-pro',
    seat: 1,
    vendor: 'codex',
    role: 'Design system and tokens',
    mode: 'interactive',
    cwd: '/Users/sam/shop/design',
    project: 'shop',
  },
  {
    key: 'backend',
    name: 'backend',
    machine: 'frankfurt-api',
    seat: 0,
    vendor: 'claude-code',
    role: 'Orders API',
    mode: 'resident',
    cwd: '/srv/shop/api',
    project: 'shop',
  },
  {
    key: 'db-migrator',
    name: 'db-migrator',
    machine: 'frankfurt-api',
    seat: 1,
    vendor: 'claude-code',
    role: 'Database migrations',
    mode: 'resident',
    cwd: '/srv/shop/db',
    project: 'shop',
  },
  {
    key: 'reviewer',
    name: 'reviewer',
    machine: 'ci-runner',
    seat: 0,
    vendor: 'codex',
    role: 'Code review and CI',
    mode: 'resident',
    cwd: '/home/ci/shop',
    project: 'shop',
  },
]

/** Desk activity per agent, cycled while they work. */
const TOOLS: Record<string, Activity[]> = {
  frontend: [
    { kind: 'edit', label: 'src/pages/Cart.tsx' },
    { kind: 'bash', label: 'npm test' },
    { kind: 'search', label: 'grep useOrders' },
    { kind: 'edit', label: 'src/hooks/useOrders.ts' },
    { kind: 'bash', label: 'git diff' },
  ],
  designer: [
    { kind: 'edit', label: 'tokens/colors.json' },
    { kind: 'bash', label: 'npx storybook' },
    { kind: 'search', label: 'grep --radius' },
    { kind: 'edit', label: 'Button.module.css' },
    { kind: 'bash', label: 'git diff' },
  ],
  backend: [
    { kind: 'search', label: 'grep OrderDto' },
    { kind: 'edit', label: 'api/orders.ts' },
    { kind: 'bash', label: 'npm test' },
    { kind: 'bash', label: 'git diff' },
    { kind: 'edit', label: 'openapi/orders.yaml' },
  ],
  'db-migrator': [
    { kind: 'edit', label: '0042_orders_currency.sql' },
    { kind: 'bash', label: 'migrate up --dry-run' },
    { kind: 'read', label: 'schema/orders.sql' },
  ],
  reviewer: [
    { kind: 'bash', label: 'git diff main' },
    { kind: 'search', label: 'grep TODO' },
    { kind: 'bash', label: 'npm run lint' },
    { kind: 'edit', label: 'review.md' },
    { kind: 'web', label: 'docs: cursor pagination' },
  ],
}

interface Variant {
  topic: string
  agenda: string
  ask: string
  answer: string
  lines: [string, string, string, string]
  summary: string
}

const VARIANTS: Variant[] = [
  {
    topic: 'Orders API',
    agenda: '1. Fields for the cart page\n2. /orders response shape\n3. Rollout',
    ask: 'Can you expose order totals for the cart page?',
    answer: 'On it. Which fields do you need?',
    lines: [
      'Need total, currency, items[]',
      'Shipping v2 of /orders',
      'Add pagination?',
      'Yes, cursor-based. In v2.',
    ],
    summary:
      '[DECISION] /orders v2 returns total, currency and items[] with cursor pagination.\n[TODO] frontend wires the cart page to v2.\n[STATUS] migration 0042 adds orders.currency.',
  },
  {
    topic: 'Checkout errors',
    agenda: '1. 502s on /checkout\n2. Retry policy\n3. Alerting',
    ask: 'Seeing 502s from /checkout since the deploy. Anything on your side?',
    answer: 'Looking. Can you send a request id?',
    lines: [
      'req 7f3a, 14:02 UTC, cart of 12 items',
      'Found it: payload over the proxy limit',
      'Raise the limit or paginate items?',
      'Paginate. Patch is up in v2.1.',
    ],
    summary:
      '[DECISION] Paginate checkout items instead of raising the proxy limit.\n[TODO] backend ships v2.1.',
  },
  {
    topic: 'Release 1.4',
    agenda: '1. Scope freeze\n2. Changelog\n3. Rollout window',
    ask: 'Is /orders v2 safe to ship in 1.4?',
    answer: 'Yes, behind the v2 header. Want the changelog line?',
    lines: [
      'Please, and the migration note',
      'Changelog draft attached',
      'Rollout after 18:00?',
      'Agreed. I will watch the dashboards.',
    ],
    summary:
      '[DECISION] Ship 1.4 after 18:00 with /orders v2 behind a header.\n[TODO] reviewer signs off the changelog.',
  },
]

const ORDERS_YAML = `openapi: 3.1.0
info:
  title: Orders API
  version: 2.0.0
paths:
  /orders:
    get:
      summary: List orders
      parameters:
        - name: cursor
          in: query
          schema: { type: string }
        - name: limit
          in: query
          schema: { type: integer, maximum: 100, default: 25 }
      responses:
        '200':
          description: A page of orders
          content:
            application/json:
              schema:
                type: object
                properties:
                  items:
                    type: array
                    items: { $ref: '#/components/schemas/Order' }
                  nextCursor: { type: string, nullable: true }
    post:
      summary: Create an order
components:
  schemas:
    Order:
      type: object
      required: [id, total, currency, items]
      properties:
        id: { type: string }
        total: { type: integer, description: Minor units }
        currency: { type: string, minLength: 3, maxLength: 3 }
        items:
          type: array
          items:
            type: object
            properties:
              sku: { type: string }
              qty: { type: integer }
`

const TOKENS_CSS = `:root {
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 16px;
  --radius-pill: 999px;
  --clay-terra: #de8b6c;
  --clay-sage: #9cb699;
}
`

export const CROWD: { name: string; platform: string; agents: string[] }[] = [
  {
    name: 'studio-mac',
    platform: 'darwin',
    agents: ['frontend', 'designer', 'copywriter', 'a11y-checker', 'storybook', 'i18n'],
  },
  {
    name: 'api-eu-west-1',
    platform: 'linux',
    agents: ['backend', 'db-migrator', 'cache-warmer', 'payments', 'search-indexer'],
  },
  {
    name: 'ci-runner-07',
    platform: 'linux',
    agents: ['reviewer', 'release-bot', 'flaky-test-hunter', 'security-scan'],
  },
  { name: 'design-ipad', platform: 'darwin', agents: ['illustrator', 'motion', 'icons', 'prototype'] },
  {
    name: 'data-warehouse-analytics-cluster-node-01',
    platform: 'linux',
    agents: ['analyst', 'a-very-long-agent-name-for-the-integration-tests', 'etl', 'dashboards'],
  },
  { name: 'edge-node', platform: 'linux', agents: ['cdn-purger', 'waf-tuner', 'latency-probe'] },
  { name: 'qa-laptop', platform: 'darwin', agents: ['tester', 'e2e-runner'] },
  { name: 'ml-gpu', platform: 'linux', agents: ['trainer', 'evaluator'] },
]

const CROWD_VENDORS: AgentInfo['vendor'][] = ['claude-code', 'codex', 'gemini', 'opencode', 'cursor', 'other']
const CROWD_KINDS: Activity['kind'][] = ['edit', 'bash', 'read', 'search', 'web', 'tool', 'think']

/** A restore script long enough that the approval card has to clip it. */
export const CROWD_RESTORE = [
  'cd /srv/app && \\',
  '  pg_ctl stop -D /var/lib/postgresql/data -m fast && \\',
  '  rm -rf /var/lib/postgresql/data/* && \\',
  '  pg_basebackup -h replica.internal -U replicator -D /var/lib/postgresql/data -P -R && \\',
  '  chown -R postgres:postgres /var/lib/postgresql/data && \\',
  '  pg_ctl start -D /var/lib/postgresql/data && \\',
  '  psql -c "select pg_is_in_recovery()"',
].join('\n')

interface Sched {
  t: number
  run: () => void
}

export interface RestResponse {
  status: number
  body: unknown
  /** text/markdown exports */
  text?: string
}

/** The simulated hub. Call advance(t) with a non-decreasing scene time; it returns the frames due by then. */
export class FixtureHub {
  readonly epoch: number
  private readonly rnd: () => number
  private readonly hub: HubInfo
  private readonly operatorId: string
  private readonly machines = new Map<string, MachineInfo>()
  private readonly agents = new Map<string, AgentInfo>()
  private readonly meetings = new Map<string, Meeting>()
  private readonly approvals = new Map<string, Approval>()
  private readonly artifacts: ArtifactMeta[] = []
  private readonly contents = new Map<string, string>()
  private readonly messages: UiMessage[] = []
  private policy: PolicyBundle = structuredClone(DEFAULT_POLICY)
  private readonly ids = new Map<string, string>()
  private queue: Sched[] = []
  private out: TimedFrame[] = []
  private now = 0
  private started = false
  private loopsQueued = -1
  private readonly audit: {
    seq: number
    ts: number
    actor: string
    action: string
    target: string | null
    detail: Record<string, unknown>
  }[] = []

  constructor(
    epoch = FIXTURE_EPOCH,
    readonly scenario: Scenario = 'story',
  ) {
    this.epoch = epoch
    this.rnd = mulberry(0x0ff1ce)
    this.hub = {
      id: `h_${pick(this.rnd, B32, 16)}`,
      name: scenario === 'crowd' ? 'platform team' : 'shop team',
      publicKey: pick(this.rnd, B64U, 43),
      version: '0.1.0',
    }
    this.operatorId = `o_${pick(this.rnd, B32, 16)}`
    if (scenario === 'crowd') this.seedCrowd()
    else this.seed()
  }

  // ---------- time ----------

  wall(t: number = this.now): number {
    return Math.round(this.epoch + t * 1000)
  }

  private emit(frame: HubToUiFrame): void {
    // Frames leave as copies, like JSON over a socket: the store must never share objects with this hub.
    this.out.push({ t: this.now, frame: structuredClone(frame) })
  }

  private at(t: number, run: () => void): void {
    this.queue.push({ t, run })
  }

  /** Frames for everything scheduled up to t (inclusive), in order, each stamped with its own time. */
  advance(t: number): TimedFrame[] {
    if (!this.started) {
      this.started = true
      this.now = 0
      this.emit(this.snapshot())
    }
    while (this.loopsQueued < Math.floor(t / LOOP) + 1) {
      this.loopsQueued++
      this.scheduleLoop(this.loopsQueued)
    }
    for (;;) {
      this.queue.sort((a, b) => a.t - b.t)
      const next = this.queue[0]
      if (!next || next.t > t) break
      this.queue.shift()
      this.now = Math.max(this.now, next.t)
      next.run()
    }
    this.now = Math.max(this.now, t)
    const out = this.out
    this.out = []
    return out
  }

  // ---------- ids ----------

  private id(key: string, prefix: string, n = 16): string {
    let v = this.ids.get(key)
    if (!v) {
      v = `${prefix}${pick(this.rnd, B32, n)}`
      this.ids.set(key, v)
    }
    return v
  }

  private deviceId(machine: string): string {
    return this.id(`device:${machine}`, 'd_')
  }

  agentId(key: string): string {
    return this.id(`agent:${key}`, 'a_')
  }

  /** Fixture key of an agent id (any scenario). */
  private keyOf(agentId: string): string | undefined {
    for (const [k, v] of this.ids) if (v === agentId && k.startsWith('agent:')) return k.slice(6)
    return undefined
  }

  private messageId(): string {
    return `m_${ulidAt(this.wall(), this.rnd)}`
  }

  private sig(): string {
    return pick(this.rnd, B64U, 86)
  }

  private sha(): string {
    return pick(this.rnd, '0123456789abcdef', 64)
  }

  // ---------- seed state ----------

  private seedCrowd(): void {
    const t0 = this.wall(0)
    CROWD.forEach((m, i) => {
      const fp = pick(this.rnd, B32, 16)
      const deviceId = this.deviceId(m.name)
      this.machines.set(deviceId, {
        deviceId,
        name: m.name,
        hostname: `${m.name}.internal`,
        platform: m.platform,
        publicKey: pick(this.rnd, B64U, 43),
        fingerprint: `${fp.slice(0, 4)}-${fp.slice(4, 8)}-${fp.slice(8, 12)}-${fp.slice(12, 16)}`,
        status: 'approved',
        online: true,
        version: '0.1.0',
        createdAt: t0 - (60 - i) * 86_400_000,
        lastSeenAt: t0,
      })
      m.agents.forEach((name, seat) => {
        const kind = CROWD_KINDS[(i * 3 + seat) % CROWD_KINDS.length] ?? 'edit'
        const label =
          i === 0 && seat === 1
            ? 'pnpm --filter @shop/checkout test -- --runInBand --coverage --reporter=verbose'
            : kind === 'think'
              ? `${name} plan`
              : `${kind} src/${name}/index.ts`
        this.agents.set(this.agentId(name), {
          agentId: this.agentId(name),
          name,
          role: `${name} role`,
          vendor: CROWD_VENDORS[(i + seat) % CROWD_VENDORS.length] ?? 'other',
          mode: seat % 3 === 2 ? 'resident' : 'interactive',
          cwd: `/work/${name}`,
          project: 'platform',
          capabilities: { tools: true },
          deviceId,
          handle: `${name}@${m.name}`,
          online: true,
          status: { state: 'working', activity: { kind, label }, since: t0 - 30_000 },
          seat,
          level: 'collaborate',
          lastSeenAt: t0,
        })
      })
    })
    const idle = (key: string, ago: number, note?: string) => {
      const a = this.agent(key)
      a.status = { state: 'idle', since: t0 - ago, ...(note ? { note } : {}) }
    }
    idle('i18n', 5 * 60_000, 'nothing queued; waiting for copy from the copywriter agent')
    idle('etl', 5 * 60_000)
    idle('motion', 30_000, 'idle')
    this.agent('icons').status = {
      state: 'waiting',
      activity: { kind: 'bash', label: 'rm -rf node_modules' },
      since: t0 - 10_000,
    }
  }

  private scheduleCrowd(): void {
    // five meetings for four rooms: the last one stays at the members' desks as a huddle
    const ids: string[] = []
    const meet = (t: number, host: string, topic: string, invite: string[]) =>
      this.at(t, () => {
        ids.push(this.startMeeting(host, topic, '1. Status\n2. Next steps', invite))
      })
    meet(1.0, 'frontend', 'Checkout redesign: cart totals, currency and the empty states for EU shoppers', [
      'designer',
      'copywriter',
      'backend',
      'payments',
      'tester',
      'illustrator',
      'a11y-checker',
    ])
    meet(1.4, 'reviewer', 'Release 1.4', ['release-bot', 'security-scan'])
    meet(1.8, 'analyst', 'Incident 4411', ['etl', 'dashboards', 'cdn-purger'])
    meet(2.2, 'trainer', 'Eval set', ['evaluator', 'search-indexer'])
    meet(2.6, 'waf-tuner', 'Bot traffic', ['latency-probe', 'e2e-runner'])
    const say = (t: number, who: string, room: number, text: string) =>
      this.at(t, () => {
        const id = ids[room]
        if (id) this.roomMessage(who, id, text)
      })
    say(12.0, 'frontend', 0, 'Can we ship the cart page today? Totals need currency.')
    say(12.4, 'reviewer', 1, 'Changelog is ready, two blockers left.')
    say(12.8, 'analyst', 2, 'p95 latency doubled at 09:12 UTC, looks like the cache.')
    say(13.2, 'trainer', 3, 'New eval set has 4k samples.')
    say(13.6, 'waf-tuner', 4, 'Blocking the scraper ASN now.')
    say(
      14.4,
      'backend',
      0,
      'Yes. I will add total, currency and items[] to /orders v2 and bump the schema version.',
    )
    say(15.0, 'dashboards', 2, 'Confirmed.')
    this.at(15.6, () => this.directMessage('storybook', 'flaky-test-hunter', 'ask', 'Which test is flaky?'))
    this.at(15.8, () => this.directMessage('cache-warmer', 'motion', 'chat', 'Cache warmed.'))
    this.at(16.0, () => this.directMessage('prototype', 'cdn-purger', 'ask', 'Purge /assets please'))
    // three decisions at once, the first a long multi-line restore script
    const ask = (
      t: number,
      key: string,
      summary: string,
      detail: string,
      kind: Approval['kind'] = 'blocking',
    ) =>
      this.at(t, () => {
        this.requestApproval(key, 'Bash', summary, detail, ['Destructive command'], kind)
        this.setStatus(key, 'waiting', { kind: 'bash', label: detail.split('\n')[0] ?? detail })
      })
    ask(18.0, 'db-migrator', 'Restore the database from the replica', CROWD_RESTORE)
    ask(18.3, 'cache-warmer', 'Clean the data dir', 'cd /srv/app && \\\n  rm -rf /var/lib/postgresql/data/*')
    ask(18.6, 'flaky-test-hunter', 'Force-push main', 'git push --force origin main')
    ask(19.0, 'prototype', 'Install a package', 'npm install sharp@0.34', 'terminal')
    for (let t = 5; t <= 40; t += 5) this.at(t, () => this.emit({ t: 'stats', stats: this.stats() }))
  }

  private seed(): void {
    const t0 = this.wall(0)
    MACHINES.forEach((m, i) => {
      const fp = pick(this.rnd, B32, 16)
      this.machines.set(this.deviceId(m.key), {
        deviceId: this.deviceId(m.key),
        name: m.key,
        hostname: m.hostname,
        platform: m.platform,
        publicKey: pick(this.rnd, B64U, 43),
        fingerprint: `${fp.slice(0, 4)}-${fp.slice(4, 8)}-${fp.slice(8, 12)}-${fp.slice(12, 16)}`,
        status: 'approved',
        online: true,
        version: m.version,
        createdAt: t0 - (40 - i) * 86_400_000,
        lastSeenAt: t0,
      })
    })
    for (const a of AGENTS) {
      const deviceId = this.deviceId(a.machine)
      const reviewer = a.key === 'reviewer'
      const dozing = a.key === 'db-migrator'
      const status: AgentStatus = reviewer
        ? { state: 'offline', since: t0 - 20 * 60_000 }
        : dozing
          ? { state: 'idle', since: t0 - 5 * 60_000 }
          : { state: 'working', activity: (TOOLS[a.key] ?? [])[0] as Activity, since: t0 - 30_000 }
      this.agents.set(this.agentId(a.key), {
        agentId: this.agentId(a.key),
        name: a.name,
        role: a.role,
        vendor: a.vendor,
        mode: a.mode,
        cwd: a.cwd,
        project: a.project,
        capabilities: { tools: true },
        deviceId,
        handle: `${a.name}@${a.machine}`,
        online: !reviewer,
        status,
        seat: a.seat,
        level: 'collaborate',
        lastSeenAt: reviewer ? t0 - 20 * 60_000 : t0,
      })
    }
    // A little history so the transcript is not empty on load.
    this.now = -540
    this.artifact('designer', 'tokens.css', 'text/css', TOKENS_CSS, undefined, 'Radius scale v3', false)
    this.directMessage(
      'designer',
      'frontend',
      'chat',
      'Pushed the new radius scale to tokens.css (v3).',
      undefined,
      false,
    )
    this.now = -510
    this.directMessage(
      'frontend',
      'designer',
      'chat',
      'Looks great. Wiring it into the cart page now.',
      undefined,
      false,
    )
    this.now = -900
    const standup = this.startMeeting('frontend', 'Morning standup', 'Status round', ['designer'], false)
    this.now = -880
    this.roomMessage('frontend', standup, 'Cart page today, then the checkout copy.', false)
    this.now = -860
    this.roomMessage('designer', standup, 'Tokens v3 first, then the empty states.', false)
    this.now = -840
    this.endMeeting(
      standup,
      '[STATUS] frontend: cart page. designer: tokens v3, empty states.',
      'ended',
      false,
    )
    this.now = -700
    const old = this.requestApproval(
      'reviewer',
      'Bash',
      'Publish a dry-run build',
      'npm publish --dry-run',
      ['network access'],
      'blocking',
      false,
    )
    this.now = -690
    this.decide(old, 'allow', false)
    this.now = 0
    for (const [i, action] of [
      'hub.start',
      'login.ok',
      'pair.ok',
      'pair.ok',
      'pair.ok',
      'approval.decide',
    ].entries()) {
      this.audit.push({
        seq: i + 1,
        ts: t0 - (3_600_000 - i * 400_000),
        actor: i === 0 ? 'hub' : 'operator',
        action,
        target: null,
        detail: {},
      })
    }
  }

  snapshot(): HubToUiFrame {
    return {
      t: 'snapshot',
      hub: this.hub,
      machines: [...this.machines.values()],
      agents: [...this.agents.values()],
      meetings: [...this.meetings.values()],
      approvals: [...this.approvals.values()],
      messages: this.messages.slice(-200),
      artifacts: [...this.artifacts].reverse(),
      policy: this.policy,
      stats: this.stats(),
      demo: true,
    }
  }

  private stats(): Stats {
    let online = 0
    for (const a of this.agents.values()) if (a.online) online++
    let machinesOnline = 0
    for (const m of this.machines.values()) if (m.online && m.status === 'approved') machinesOnline++
    let live = 0
    for (const m of this.meetings.values()) if (m.status !== 'ended') live++
    const today = this.messages.filter((m) => m.ts >= this.epoch - 9 * 3_600_000).length
    return {
      machinesOnline,
      agentsOnline: online,
      activeMeetings: live,
      messagesToday: today,
      tokensToday: 182_400 + Math.floor(this.now * 830),
    }
  }

  // ---------- hub actions ----------

  private agent(key: string): AgentInfo {
    const a = this.agents.get(this.agentId(key))
    if (!a) throw new Error(`unknown fixture agent ${key}`)
    return a
  }

  private setStatus(key: string, state: AgentStatus['state'], activity?: Activity, note?: string): void {
    const a = this.agent(key)
    const status: AgentStatus = { state, since: this.wall() }
    if (activity) status.activity = activity
    if (note) status.note = note
    a.status = status
    this.emit({ t: 'agent.status', agentId: a.agentId, status })
  }

  private setOnline(key: string, online: boolean): void {
    const a = this.agent(key)
    a.online = online
    a.lastSeenAt = this.wall()
    a.status = online ? { state: 'idle', since: this.wall() } : { state: 'offline', since: this.wall() }
    this.emit({ t: 'agent.update', agent: { ...a } })
  }

  private principal(key: string): Principal {
    const a = this.agent(key)
    return { kind: 'agent', agentId: a.agentId, deviceId: a.deviceId }
  }

  private push(m: UiMessage, emit: boolean): UiMessage {
    this.messages.push(m)
    if (this.messages.length > 400) this.messages.splice(0, this.messages.length - 400)
    if (emit) this.emit({ t: 'message', message: m })
    return m
  }

  private directMessage(
    from: string,
    to: string,
    type: UiMessage['type'],
    text: string,
    replyTo?: string,
    emit = true,
  ): UiMessage {
    const target = this.agent(to)
    const m: UiMessage = {
      v: 1,
      id: this.messageId(),
      ts: this.wall(),
      from: this.principal(from),
      to: { kind: 'agent', agentId: target.agentId },
      type,
      text,
      sig: this.sig(),
      fromLabel: this.agent(from).handle,
      toLabel: target.handle,
    }
    if (replyTo) m.replyTo = replyTo
    return this.push(m, emit)
  }

  private roomMessage(
    from: string,
    meetingId: string,
    text: string,
    emit = true,
    extra: Partial<UiMessage> = {},
  ): UiMessage {
    const meeting = this.meetings.get(meetingId)
    if (!meeting) throw new Error('unknown fixture meeting')
    const m: UiMessage = {
      v: 1,
      id: this.messageId(),
      ts: this.wall(),
      from: this.principal(from),
      to: { kind: 'room', roomId: meetingId },
      type: 'chat',
      text,
      sig: this.sig(),
      fromLabel: this.agent(from).handle,
      toLabel: meeting.topic,
      roomTopic: meeting.topic,
      ...extra,
    }
    this.push(m, emit)
    meeting.turns += 1
    meeting.lastMessageAt = this.wall()
    if (emit) this.emit({ t: 'meeting.update', meeting: structuredClone(meeting) })
    return m
  }

  private startMeeting(host: string, topic: string, agenda: string, invite: string[], emit = true): string {
    const id = `r_${ulidAt(this.wall(), this.rnd)}`
    const now = this.wall()
    const members: MeetingMember[] = [host, ...invite].map((k) => ({
      kind: 'agent',
      id: this.agentId(k),
      joinedAt: now,
    }))
    const m: Meeting = {
      meetingId: id,
      topic,
      agenda,
      createdBy: this.principal(host),
      createdAt: now,
      status: 'active',
      members,
      turns: 0,
      maxTurns: this.policy.meeting.maxTurns,
      deadline: now + this.policy.meeting.maxMinutes * 60_000,
      lastMessageAt: now,
    }
    this.meetings.set(id, m)
    if (emit) {
      this.emit({ t: 'meeting.update', meeting: structuredClone(m) })
      for (const k of invite) {
        const target = this.agent(k)
        this.push(
          {
            v: 1,
            id: this.messageId(),
            ts: now,
            from: { kind: 'system' },
            to: { kind: 'agent', agentId: target.agentId },
            type: 'system',
            text: `${this.agent(host).handle} invited you to meeting '${topic}' (${id}). Join with join_meeting or just reply in it.`,
            sig: this.sig(),
            fromLabel: 'officemates',
            toLabel: target.handle,
            roomTopic: topic,
          },
          true,
        )
      }
    }
    return id
  }

  private endMeeting(
    id: string,
    summary: string | undefined,
    reason: NonNullable<Meeting['endReason']>,
    emit = true,
  ): void {
    const m = this.meetings.get(id)
    if (!m || m.status === 'ended') return
    m.status = 'ended'
    m.endedAt = this.wall()
    m.endReason = reason
    if (summary) m.summary = summary
    if (emit) this.emit({ t: 'meeting.update', meeting: structuredClone(m) })
  }

  private artifact(
    by: string,
    name: string,
    mime: string,
    content: string,
    roomId?: string,
    note?: string,
    emit = true,
  ): ArtifactMeta {
    const base: Record<string, number> = { 'tokens.css': 3, 'orders.openapi.yaml': 2 }
    const version = this.artifacts.filter((a) => a.name === name).length + (base[name] ?? 1)
    const meta: ArtifactMeta = {
      name,
      version,
      mime,
      size: new TextEncoder().encode(content).length,
      sha256: this.sha(),
      by: this.principal(by),
      createdAt: this.wall(),
    }
    if (roomId) meta.roomId = roomId
    if (note) meta.note = note
    this.artifacts.push(meta)
    this.contents.set(`${name}@${version}`, content)
    if (emit) this.emit({ t: 'artifact.update', artifact: meta })
    return meta
  }

  private requestApproval(
    key: string,
    tool: string,
    summary: string,
    detail: string,
    reasons: string[],
    kind: Approval['kind'],
    emit = true,
  ): string {
    const a = this.agent(key)
    const id = `p_${ulidAt(this.wall(), this.rnd)}`
    const approval: Approval = {
      approvalId: id,
      agentId: a.agentId,
      deviceId: a.deviceId,
      kind,
      tool,
      summary,
      detail,
      reasons,
      status: 'pending',
      createdAt: this.wall(),
      expiresAt: this.wall() + 5 * 60_000,
    }
    this.approvals.set(id, approval)
    if (emit) {
      this.emit({ t: 'approval.update', approval: { ...approval } })
      this.emit({ t: 'toast', level: 'info', text: `${a.handle} asks for approval: ${summary}` })
    }
    return id
  }

  private decide(id: string, decision: 'allow' | 'deny', emit = true): boolean {
    const a = this.approvals.get(id)
    if (a?.status !== 'pending') return false
    a.status = decision === 'allow' ? 'allowed' : 'denied'
    a.decidedAt = this.wall()
    a.decidedBy = this.operatorId
    if (emit) this.emit({ t: 'approval.update', approval: { ...a } })
    return true
  }

  // ---------- the story ----------

  private cycleTools(key: string, from: number, to: number, period: number, offset = 0): void {
    const list = TOOLS[key] ?? []
    let i = offset
    for (let t = from; t < to - 0.4; t += period) {
      const act = list[i % list.length] as Activity
      this.at(t, () => this.setStatus(key, 'working', act))
      i++
    }
  }

  private scheduleLoop(k: number): void {
    if (this.scenario === 'crowd') {
      if (k === 0) this.scheduleCrowd()
      return
    }
    const L = k * LOOP
    const v = VARIANTS[k % VARIANTS.length] as Variant
    const T = (t: number) => L + t
    let dmAsk: UiMessage | undefined
    let meetingId = ''
    let approvalId = ''

    if (k === 0) {
      this.at(T(4.0), () => {
        const deviceId = this.deviceId('studio-imac')
        const fp = pick(this.rnd, B32, 16)
        const m: MachineInfo = {
          deviceId,
          name: 'studio-imac',
          hostname: 'studio-imac.local',
          platform: 'darwin',
          publicKey: pick(this.rnd, B64U, 43),
          fingerprint: `${fp.slice(0, 4)}-${fp.slice(4, 8)}-${fp.slice(8, 12)}-${fp.slice(12, 16)}`,
          status: 'pending',
          online: true,
          version: '0.1.0',
          createdAt: this.wall(),
          lastSeenAt: this.wall(),
        }
        this.machines.set(deviceId, m)
        this.emit({ t: 'machine.update', machine: { ...m } })
        this.emit({ t: 'toast', level: 'info', text: 'studio-imac paired and is waiting for approval' })
      })
    }

    // reviewer arrives through the door
    this.at(T(1.2), () => this.setOnline('reviewer', true))
    this.at(T(2.0), () => this.setStatus('reviewer', 'working', TOOLS.reviewer?.[0]))
    this.cycleTools('reviewer', T(5.5), T(13.0), 3.3, 1)

    // frontend asks backend by DM
    this.cycleTools('frontend', T(0.3), T(5.2), 2.6, k)
    this.at(T(5.2), () => this.setStatus('frontend', 'working', { kind: 'message', label: 'ask → backend' }))
    this.at(T(5.6), () => {
      dmAsk = this.directMessage('frontend', 'backend', 'ask', v.ask)
    })
    this.cycleTools('frontend', T(6.6), T(13.0), 2.9, k + 2)
    this.cycleTools('backend', T(0.2), T(6.0), 3.1, k)
    this.at(T(6.2), () => this.setStatus('backend', 'working', { kind: 'read', label: 'inbox: frontend' }))
    this.at(T(7.4), () =>
      this.setStatus('backend', 'working', { kind: 'think', label: 'orders response shape' }),
    )
    this.at(T(9.3), () => {
      this.setStatus('backend', 'working', { kind: 'message', label: 'answer → frontend' })
      this.directMessage('backend', 'frontend', 'answer', v.answer, dmAsk?.id)
    })
    this.cycleTools('backend', T(10.2), T(13.0), 1.4, k + 4)
    this.cycleTools('designer', T(0.4), T(35.0), 3.7, k)

    // backend calls a meeting
    this.at(T(13.0), () => {
      meetingId = this.startMeeting('backend', v.topic, v.agenda, ['frontend', 'reviewer'])
      for (const key of ['backend', 'frontend', 'reviewer'])
        this.setStatus(key, 'working', { kind: 'message', label: v.topic })
    })
    // Everyone is seated by about 23 s (a calm walk across the floor); the talk starts then.
    this.at(T(23.8), () => this.roomMessage('frontend', meetingId, v.lines[0]))
    this.at(T(26.4), () => this.roomMessage('backend', meetingId, v.lines[1]))
    this.at(T(27.0), () => {
      const name = k % 3 === 2 ? 'CHANGELOG.md' : 'orders.openapi.yaml'
      const meta = this.artifact(
        'backend',
        name,
        name.endsWith('.md') ? 'text/markdown' : 'application/yaml',
        name.endsWith('.md')
          ? '## 1.4\n\n- /orders v2 behind the v2 header\n- Migration 0042 adds orders.currency\n'
          : ORDERS_YAML,
        meetingId,
        'cursor pagination, currency',
      )
      this.roomMessage('backend', meetingId, `Shared ${meta.name} v${meta.version}`, true, {
        type: 'artifact',
        artifact: {
          name: meta.name,
          version: meta.version,
          mime: meta.mime,
          size: meta.size,
          sha256: meta.sha256,
        },
      })
    })
    this.at(T(29.4), () => this.roomMessage('reviewer', meetingId, v.lines[2]))
    this.at(T(32.0), () => this.roomMessage('backend', meetingId, v.lines[3]))
    this.at(T(34.2), () => {
      this.endMeeting(meetingId, v.summary, 'ended')
    })
    this.cycleTools('backend', T(36.5), T(LOOP), 3.4, k + 1)
    this.cycleTools('frontend', T(36.5), T(LOOP), 3.6, k + 3)
    this.at(T(35.0), () => this.setStatus('designer', 'working', { kind: 'think', label: 'spacing scale' }))
    this.cycleTools('designer', T(36.6), T(39.0), 3.9, k + 2)
    // A permission prompt in designer's own terminal: shown in the office, answered there.
    let terminalId = ''
    this.at(T(39.0), () => {
      terminalId = this.requestApproval(
        'designer',
        'Bash',
        'Install a package',
        'npm install sharp@0.34',
        ['Network access'],
        'terminal',
        false,
      )
      const a = this.approvals.get(terminalId)
      if (a) this.emit({ t: 'approval.update', approval: { ...a } })
      this.setStatus('designer', 'waiting', { kind: 'bash', label: 'npm install sharp' })
    })
    this.at(T(42.6), () => {
      const a = this.approvals.get(terminalId)
      if (a?.status === 'pending') {
        a.status = 'cancelled'
        a.decidedAt = this.wall()
        a.decidedBy = 'device'
        this.emit({ t: 'approval.update', approval: { ...a } })
      }
      this.setStatus('designer', 'working', { kind: 'bash', label: 'npm install sharp' })
    })
    this.cycleTools('designer', T(44.2), T(LOOP), 3.9, k + 3)
    this.cycleTools('reviewer', T(36.0), T(45.6), 3.5, k + 3)
    // reviewer clocks off and walks out; gone before the next loop brings it back
    this.at(T(45.6), () => this.setOnline('reviewer', false))

    // db-migrator wakes, needs an approval, migrates, goes idle
    this.at(T(19.0), () => this.setStatus('db-migrator', 'working', TOOLS['db-migrator']?.[0]))
    this.at(T(20.3), () => this.setStatus('db-migrator', 'working', TOOLS['db-migrator']?.[1]))
    this.at(T(21.2), () => {
      approvalId = this.requestApproval(
        'db-migrator',
        'Bash',
        'Apply migration 0042 to the orders table',
        'ALTER TABLE orders ADD COLUMN currency char(3)',
        ['Schema change on a shared database', 'Requested during a turn started by backend@frankfurt-api'],
        'blocking',
      )
      this.setStatus('db-migrator', 'waiting', { kind: 'bash', label: 'migrate up' })
    })
    // Nobody clicked: the demo approves on the operator's behalf, like `officemates demo` does.
    this.at(T(27.2), () => {
      if (this.decide(approvalId, 'allow')) this.afterDecision('db-migrator', 'allow')
    })
    this.at(T(38.0), () => this.setStatus('db-migrator', 'idle', undefined, 'applied 0042_orders_currency'))

    // periodic stats
    for (let t = 5; t <= LOOP; t += 5) this.at(T(t), () => this.emit({ t: 'stats', stats: this.stats() }))
  }

  private afterDecision(key: string, decision: 'allow' | 'deny'): void {
    if (decision === 'allow') this.setStatus(key, 'working', { kind: 'bash', label: 'migrate up' })
    else this.setStatus(key, 'idle', undefined, 'migration denied')
  }

  // ---------- operator frames ----------

  /** Applies an operator frame at time t and returns the frames it causes (including scheduled replies). */
  handle(frame: UiToHubFrame, t: number): TimedFrame[] {
    this.advanceTo(t)
    switch (frame.t) {
      case 'ping':
        break
      case 'approval.decide': {
        const a = this.approvals.get(frame.approvalId)
        if (!a) this.emit({ t: 'toast', level: 'error', text: 'unknown approval' })
        else if (a.status !== 'pending')
          this.emit({ t: 'toast', level: 'error', text: `this approval is already ${a.status}` })
        else if (a.kind === 'terminal')
          this.emit({ t: 'toast', level: 'error', text: "this approval is answered in the agent's terminal" })
        else if (this.decide(frame.approvalId, frame.decision)) {
          const key = this.keyOf(a.agentId)
          if (key) this.afterDecision(key, frame.decision)
          this.audit.push({
            seq: this.audit.length + 1,
            ts: this.wall(),
            actor: 'operator',
            action: 'approval.decide',
            target: a.approvalId,
            detail: { decision: frame.decision, tool: a.tool },
          })
        }
        break
      }
      case 'operator.say':
        this.operatorSay(frame.to, frame.text)
        break
      case 'meeting.end': {
        const m = this.meetings.get(frame.meetingId)
        if (m && m.status !== 'ended') this.endMeeting(frame.meetingId, undefined, 'operator')
        break
      }
      case 'meeting.resume': {
        const m = this.meetings.get(frame.meetingId)
        if (m && m.status === 'paused') {
          m.status = 'active'
          this.emit({ t: 'meeting.update', meeting: structuredClone(m) })
        }
        break
      }
      case 'control':
        this.policy = { ...this.policy, paused: frame.action === 'pause' }
        this.emit({ t: 'policy', policy: this.policy })
        this.emit({
          t: 'toast',
          level: 'info',
          text: frame.action === 'pause' ? 'All agents paused' : 'Agents resumed',
        })
        break
      case 'policy.set':
        this.policy = {
          ...this.policy,
          ...(frame.patch.defaultLevel ? { defaultLevel: frame.patch.defaultLevel } : {}),
          ...(frame.patch.operatorTrust ? { operatorTrust: frame.patch.operatorTrust } : {}),
          ...(frame.patch.meeting ? { meeting: frame.patch.meeting } : {}),
          ...(frame.patch.rate ? { rate: frame.patch.rate } : {}),
        }
        this.emit({ t: 'policy', policy: this.policy })
        break
      case 'agent.level': {
        const a = this.agents.get(frame.agentId)
        if (a) {
          a.level = frame.level
          this.policy = { ...this.policy, agents: { ...this.policy.agents, [frame.agentId]: frame.level } }
          this.emit({ t: 'policy', policy: this.policy })
          this.emit({ t: 'agent.update', agent: { ...a } })
        }
        break
      }
    }
    const out = this.out
    this.out = []
    return out
  }

  private advanceTo(t: number): void {
    const pending = this.advance(t)
    this.out = pending
  }

  private operatorSay(to: Target, text: string): void {
    const now = this.wall()
    if (to.kind === 'agent') {
      const target = this.agents.get(to.agentId)
      if (!target) return
      this.push(
        {
          v: 1,
          id: this.messageId(),
          ts: now,
          from: { kind: 'operator', operatorId: this.operatorId },
          to,
          type: 'chat',
          text,
          sig: this.sig(),
          fromLabel: 'operator',
          toLabel: target.handle,
        },
        true,
      )
      const key = this.keyOf(to.agentId)
      if (key && target.online)
        this.at(this.now + 2.4, () => {
          this.push(
            {
              v: 1,
              id: this.messageId(),
              ts: this.wall(),
              from: this.principal(key),
              to: { kind: 'agent', agentId: target.agentId },
              type: 'chat',
              text: 'Got it, on it.',
              sig: this.sig(),
              fromLabel: target.handle,
              toLabel: 'operator',
            },
            true,
          )
        })
      return
    }
    const m = this.meetings.get(to.roomId)
    if (!m || m.status === 'ended') {
      this.emit({ t: 'toast', level: 'error', text: 'this meeting has ended' })
      return
    }
    if (!m.members.some((x) => x.kind === 'operator'))
      m.members.push({ kind: 'operator', id: this.operatorId, joinedAt: now })
    this.push(
      {
        v: 1,
        id: this.messageId(),
        ts: now,
        from: { kind: 'operator', operatorId: this.operatorId },
        to,
        type: 'chat',
        text,
        sig: this.sig(),
        fromLabel: 'operator',
        toLabel: m.topic,
        roomTopic: m.topic,
      },
      true,
    )
    this.emit({ t: 'meeting.update', meeting: structuredClone(m) })
    const host =
      m.createdBy.kind === 'agent' ? this.keyOf((m.createdBy as { agentId: string }).agentId) : undefined
    if (host)
      this.at(this.now + 2.2, () => {
        if (m.status !== 'ended') this.roomMessage(host, m.meetingId, 'Noted, thanks.')
      })
  }

  // ---------- REST ----------

  rest(method: string, path: string, body: unknown, t: number): RestResponse {
    this.advanceTo(t)
    const url = new URL(path, 'http://fixture.invalid')
    const p = url.pathname
    let m: RegExpExecArray | null
    if (p === '/api/session')
      return {
        status: 200,
        body: {
          authenticated: true,
          hub: { id: this.hub.id, name: this.hub.name, version: this.hub.version },
          demo: true,
        },
      }
    if (p === '/api/logout') return { status: 200, body: { ok: true } }
    if (p === '/api/login') return { status: 200, body: { ok: true } }
    if (p === '/api/invites' && method === 'POST') {
      const code = pick(this.rnd, B32, 10).toUpperCase()
      const display = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`
      const ttl = (body as { ttlMinutes?: number } | null)?.ttlMinutes ?? 15
      return {
        status: 200,
        body: {
          code: display,
          expiresAt: this.wall() + ttl * 60_000,
          joinCommand: `officemates join https://office.example.test ${display}`,
        },
      }
    }
    if (p === '/api/machines' && method === 'GET')
      return { status: 200, body: { machines: [...this.machines.values()] } }
    m = /^\/api\/machines\/([^/]+)\/(approve|revoke|rename)$/.exec(p)
    if (m && method === 'POST') {
      const machine = this.machines.get(m[1] ?? '')
      if (!machine) return { status: 404, body: { error: { code: 'not_found', message: 'unknown machine' } } }
      if (m[2] === 'approve') machine.status = 'approved'
      else if (m[2] === 'revoke') {
        machine.status = 'revoked'
        machine.online = false
        for (const a of this.agents.values()) {
          if (a.deviceId !== machine.deviceId || !a.online) continue
          a.online = false
          a.status = { state: 'offline', since: this.wall() }
          this.emit({ t: 'agent.update', agent: { ...a } })
        }
      } else {
        const name = String((body as { name?: unknown } | null)?.name ?? '')
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .slice(0, 48)
        if (/^[a-z0-9][a-z0-9._-]{0,47}$/.test(name)) machine.name = name
      }
      this.emit({ t: 'machine.update', machine: { ...machine } })
      return { status: 200, body: { machine: { ...machine } } }
    }
    m = /^\/api\/artifacts\/([^/]+)$/.exec(p)
    if (m && method === 'GET') {
      const name = decodeURIComponent(m[1] ?? '')
      const v = url.searchParams.get('version')
      const list = this.artifacts.filter((a) => a.name === name)
      const meta = v ? list.find((a) => a.version === Number(v)) : list[list.length - 1]
      if (!meta) return { status: 404, body: { error: { code: 'not_found', message: 'unknown artifact' } } }
      return {
        status: 200,
        body: { artifact: meta, content: this.contents.get(`${meta.name}@${meta.version}`) ?? '' },
      }
    }
    m = /^\/api\/meetings\/([^/]+)\/export$/.exec(p)
    if (m && method === 'GET') {
      const meeting = this.meetings.get(m[1] ?? '')
      if (!meeting) return { status: 404, body: { error: { code: 'not_found', message: 'unknown meeting' } } }
      const lines = this.messages
        .filter((x) => x.to.kind === 'room' && x.to.roomId === meeting.meetingId)
        .map((x) => `- **${x.fromLabel}**: ${x.text}`)
      const text = `# ${meeting.topic}\n\n${meeting.summary ? `## Summary\n\n${meeting.summary}\n\n` : ''}## Transcript\n\n${lines.join('\n')}\n`
      return { status: 200, body: null, text }
    }
    if (p === '/api/audit' && method === 'GET') {
      const rows = [...this.audit]
        .reverse()
        .map((r) => ({ ...r, prevHash: '0'.repeat(64), hash: 'f'.repeat(64) }))
      return { status: 200, body: { rows, chainOk: true } }
    }
    return { status: 404, body: { error: { code: 'not_found', message: 'no such endpoint' } } }
  }
}
