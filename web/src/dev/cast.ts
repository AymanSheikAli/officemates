// Who and what is in the two simulated offices.

import type { Activity, AgentInfo } from '../../../src/shared/protocol'
import type { AgentDef, MachineDef } from './sim-office'

// ---------- the story: a small shop team ----------

export const MACHINES: MachineDef[] = [
  {
    name: 'macbook-pro',
    hostname: 'macbook-pro.local',
    platform: 'darwin',
    ageDays: 40,
    localPolicy: { maxLevel: 'collaborate', operatorTrust: 'user', remoteApprovals: 'on' },
  },
  {
    name: 'frankfurt-api',
    hostname: 'api-fra-1',
    platform: 'linux',
    ageDays: 39,
    localPolicy: { maxLevel: 'collaborate', operatorTrust: 'user', remoteApprovals: 'on' },
  },
  {
    name: 'ci-runner',
    hostname: 'ci-runner-07',
    platform: 'linux',
    ageDays: 38,
    localPolicy: { maxLevel: 'observe', operatorTrust: 'peer', remoteApprovals: 'off' },
  },
]

export const AGENTS: AgentDef[] = [
  {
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

/** What each agent does at its desk, one after the other. */
export const TOOLS: Record<string, Activity[]> = {
  frontend: [
    { kind: 'edit', label: 'src/pages/Cart.tsx' },
    { kind: 'bash', label: 'npm test' },
    { kind: 'search', label: 'useOrders' },
    { kind: 'edit', label: 'src/hooks/useOrders.ts' },
    { kind: 'bash', label: 'git diff' },
  ],
  designer: [
    { kind: 'edit', label: 'tokens/colors.json' },
    { kind: 'bash', label: 'npx storybook' },
    { kind: 'search', label: '--radius' },
    { kind: 'edit', label: 'Button.module.css' },
    { kind: 'bash', label: 'git diff' },
  ],
  backend: [
    { kind: 'search', label: 'OrderDto' },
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
    { kind: 'search', label: 'TODO' },
    { kind: 'bash', label: 'npm run lint' },
    { kind: 'edit', label: 'review.md' },
    { kind: 'web', label: 'cursor pagination' },
  ],
}

/** What an agent answers when the person writes to it, one after the other. */
export const ANSWERS: Record<string, string[]> = {
  frontend: [
    'The cart shows totals with the currency now. Next is the empty state, and nothing is blocking me.',
    'Done. All 48 tests pass:\n\n```\nnpm test\n  48 passed (3.2 s)\n```\n\nThe branch is `cart-totals`.',
  ],
  designer: [
    'I am on the empty states. Two of three are finished, the last one needs a picture.',
    'Changed. Buttons and cards use `--radius-md` everywhere now.',
  ],
  backend: [
    '`/orders` v2 returns **total**, **currency** and **items[]**. Two things are left:\n\n1. cursor pagination\n2. the changelog entry\n\nBoth today.',
    'Found it. The proxy cut requests over 1 MB. I raised the limit to 5 MB and added a test.',
  ],
  'db-migrator': [
    'Migration 0042 is ready. It adds one column and takes about 4 seconds on the live table.',
    'The backup from last night is fine: 2.1 GB, restored and checked.',
  ],
  reviewer: [
    'One pull request is open: `cart-totals`. The code is good, I asked for one more test.',
    'Lint and tests are green on `main`.',
  ],
}

export interface Variant {
  topic: string
  agenda: string
  ask: string
  answer: string
  lines: [string, string, string, string]
  summary: string
  /** What the host tells the person afterwards. */
  report: string
}

export const VARIANTS: Variant[] = [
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
    report:
      'We agreed on the orders API: v2 returns total, currency and items, with cursor pagination. I start on it now.',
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
    report: 'The 502s came from carts with more than 10 items. The fix is in v2.1, which goes out next.',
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
    report: 'Release 1.4 is ready to go out after 18:00. The changelog draft is in the meeting.',
  },
]

export const ORDERS_YAML = `openapi: 3.1.0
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

export const CHANGELOG_MD = `## 1.4

- \`/orders\` v2 behind the v2 header
- Migration 0042 adds \`orders.currency\`
`

export const TOKENS_CSS = `:root {
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 16px;
  --radius-pill: 999px;
  --clay-terra: #de8b6c;
  --clay-sage: #9cb699;
}
`

// ---------- the crowd: a busy office for layout checks ----------

export const CROWD: { name: string; platform: string; version?: string; agents: string[] }[] = [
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
    version: '0.1.0',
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

export const CROWD_VENDORS: AgentInfo['vendor'][] = [
  'claude-code',
  'codex',
  'gemini',
  'opencode',
  'cursor',
  'other',
]
export const CROWD_KINDS: Activity['kind'][] = ['edit', 'bash', 'read', 'search', 'web', 'tool', 'think']

/** A restore script long enough to need its own scroll area on the approval card. */
export const CROWD_RESTORE = [
  'cd /srv/app && \\',
  '  pg_ctl stop -D /var/lib/postgresql/data -m fast && \\',
  '  rm -rf /var/lib/postgresql/data/* && \\',
  '  pg_basebackup -h replica.internal -U replicator -D /var/lib/postgresql/data -P -R && \\',
  '  chown -R postgres:postgres /var/lib/postgresql/data && \\',
  '  pg_ctl start -D /var/lib/postgresql/data && \\',
  '  psql -c "select pg_is_in_recovery()"',
].join('\n')
