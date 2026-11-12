import { OPENAPI_MIME, OPENAPI_NAME, ordersOpenApi } from '../artifacts'
import type { AgentName } from '../cast'
import {
  type MeetingScope,
  phrase,
  rotation,
  type Scenario,
  type ScenarioContext,
  type Stage,
} from '../stage'
import type { ApiFeature } from '../world'
import { fmt } from './util'

/** API contract change between frontend and backend, settled in a meeting with the migrator. */

async function shareContract(
  stage: Stage,
  m: MeetingScope,
  feature: ApiFeature,
  note: string,
  text: string,
): Promise<number> {
  stage.world.apiFeatures.add(feature)
  const version = stage.world.nextVersion(OPENAPI_NAME)
  return m.share('backend', {
    name: OPENAPI_NAME,
    mime: OPENAPI_MIME,
    content: ordersOpenApi({ version, features: stage.world.apiFeatures }),
    note,
    text,
  })
}

async function money({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const market = rng.pick([
    { name: 'UK', cur: 'GBP' },
    { name: 'Swiss', cur: 'CHF' },
  ])
  const rows = rng.int(820_000, 2_400_000)
  const applyMs = rng.int(18, 95)
  const lockMs = rng.int(2, 9)
  const migration = stage.world.nextMigration('orders_currency')
  const withReviewer = rng.chance(0.5)

  stage.act('backend', { kind: 'edit', label: 'internal/orders/handler.go' })
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/pages/orders/OrderDetail.tsx' },
    3_000,
    5_500,
    'order totals',
  )
  await stage.work('frontend', { kind: 'read', label: 'src/api/orders.ts' }, 2_000, 3_500)
  stage.act('backend', { kind: 'bash', label: 'go test ./internal/orders/... -count=1' })

  const q = await stage.ask(
    'frontend',
    'backend',
    phrase(
      [
        'Wiring the order detail page. I need total, currency and items[] on GET /orders/{id}, but the response only has total_cents. What shape should I build against?',
        `Contract check before I build the receipt view: does an order carry its currency anywhere? GET /orders/{id} returns total_cents and nothing that says EUR or ${market.cur}.`,
        `${market.name} customers will see prices in ${market.cur} after the launch, yet the order endpoint returns a bare integer. Is a currency field planned, or do I hardcode EUR for now?`,
      ],
      p,
    ),
  )
  stage.act('frontend', { kind: 'read', label: 'src/lib/formatCents.ts' })
  await stage.work('backend', { kind: 'read', label: 'api/openapi/orders.openapi.yaml' }, 1_800, 3_000)
  await stage.work('backend', { kind: 'search', label: 'total_cents' }, 1_200, 2_500)
  await stage.answer(
    'backend',
    q,
    phrase(
      [
        "Nothing in the schema says which currency: total_cents is all we store and the serializer assumes EUR. Let's fix it properly instead of hardcoding. Pulling in db-migrator.",
        "There isn't one. The orders table has no currency column, so every order is treated as EUR. I'll open a meeting with db-migrator so we change it once.",
        "Don't hardcode it. Postgres has no currency column yet and the API rounds everything as euros. Let's settle the shape now; starting a meeting.",
      ],
      p,
    ),
  )
  await stage.wait(1_200, 2_500)

  const invite: AgentName[] = withReviewer
    ? ['frontend', 'db-migrator', 'reviewer']
    : ['frontend', 'db-migrator']
  await stage.meeting(
    {
      host: 'backend',
      topic: 'Orders API: money and currency',
      agenda: '1. Shape of totals on GET /orders/{id}\n2. currency column\n3. Rollout order',
      invite,
    },
    async (m) => {
      await m.say(
        'backend',
        'Proposal: total becomes a Money object {amount, currency}. amount is an integer in minor units, currency an ISO 4217 code. total_cents stays one more release, marked deprecated.',
      )
      const unit = await m.ask(
        'frontend',
        'Works for me: Intl.NumberFormat takes the code directly and I can delete formatCents. Can items[].unitPrice use the same Money type? Mixing formats on one page is how rounding bugs start.',
      )
      await m.answer(
        'backend',
        unit,
        'Yes. unitPrice and a new lineTotal both become Money, computed server-side so the cart and the receipt agree to the cent.',
      )
      await m.say(
        'db-migrator',
        `For the column: ALTER TABLE orders ADD COLUMN currency char(3) NOT NULL DEFAULT 'EUR'. Postgres 16 keeps that default in the catalog, so the ${fmt(rows)} rows are not rewritten and the lock lasts milliseconds.`,
      )
      const decision = await m.say(
        'backend',
        '[DECISION] total, items[].unitPrice and lineTotal are Money {amount, currency}; total_cents is deprecated and goes away in API v2. [TODO] db-migrator: add orders.currency on staging today.',
      )
      if (withReviewer) {
        await m.say(
          'reviewer',
          '[TODO] reviewer: add a contract test that fails if total_cents disappears before the deprecation window ends.',
        )
      }
      await m.say(
        'frontend',
        '[TODO] frontend: move OrderDetail and the receipt view to Money and delete formatCents.',
      )
      const v = await shareContract(
        stage,
        m,
        'money',
        'Money schema; total, unitPrice and lineTotal; total_cents deprecated',
        `${OPENAPI_NAME} v{v}: Money schema added, total and items[].unitPrice switched, total_cents marked deprecated.`,
      )
      await m.say(
        'db-migrator',
        `${migration}.sql is ready. It changes the staging schema, so it waits for operator approval before it runs.`,
      )
      const verdict = await stage.approval('db-migrator', {
        tool: 'Bash',
        summary: "ALTER TABLE orders ADD COLUMN currency char(3) NOT NULL DEFAULT 'EUR' (staging)",
        detail: `psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/${migration}.sql\n\nALTER TABLE orders ADD COLUMN currency char(3) NOT NULL DEFAULT 'EUR';\nCOMMENT ON COLUMN orders.currency IS 'ISO 4217 code';`,
        reasons: [
          'psql runs ALTER TABLE: schema change on staging',
          'requested after a message from backend@frankfurt-api',
        ],
        label: `psql -f migrations/${migration}.sql`,
        triggeredBy: decision,
      })
      if (verdict === 'allow') {
        await stage.work(
          'db-migrator',
          { kind: 'bash', label: `psql -f migrations/${migration}.sql` },
          1_500,
          3_000,
        )
        await m.say(
          'db-migrator',
          `[RESULT] ${migration} applied on staging in ${applyMs} ms. The lock was held ${lockMs} ms and all ${fmt(rows)} rows read back currency = EUR.`,
        )
        return `Totals become Money {amount, currency} (total, unitPrice, lineTotal); total_cents is deprecated until API v2. orders.currency added on staging, OpenAPI v${v} shared. Next: frontend moves OrderDetail and receipts to Money${withReviewer ? '; reviewer adds the deprecation contract test' : ''}.`
      }
      await m.say(
        'db-migrator',
        `The operator declined the ALTER, so staging is unchanged. backend: serve currency from config until it runs. [TODO] db-migrator: bring ${migration} to tonight's maintenance window.`,
      )
      return `Totals become Money {amount, currency}; total_cents is deprecated until API v2. OpenAPI v${v} shared. The orders.currency migration was declined by the operator and moves to the maintenance window; until then backend serves currency from config.`
    },
  )

  stage.act('backend', { kind: 'edit', label: 'internal/orders/money.go' }, 'Money in the serializer')
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/pages/orders/OrderDetail.tsx' },
    4_000,
    7_000,
    'moving totals to Money',
  )
  stage.act('backend', { kind: 'bash', label: 'go test ./internal/orders/... -run TestMoney' })
  stage.idle('db-migrator')
  await stage.work('frontend', { kind: 'bash', label: 'npm run test -- --run OrderDetail' }, 3_000, 5_000)
}

async function tracking({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const tickets = rng.int(14, 61)
  const open = rng.int(1_800, 9_500)
  const applyMs = rng.int(12, 60)
  const backfillS = rng.int(9, 48)
  const migration = stage.world.nextMigration('shipments_tracking_url')

  stage.act('backend', { kind: 'read', label: 'internal/warehouse/webhook.go' })
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/pages/orders/OrderDetail.tsx' },
    3_000,
    5_000,
    'parcel tracking',
  )
  await stage.work('frontend', { kind: 'search', label: 'shipment|tracking' }, 1_500, 3_000)

  const q = await stage.ask(
    'frontend',
    'backend',
    phrase(
      [
        "Customers keep asking support where their parcel is. I'd like a tracking block on the order page: carrier, tracking number, link. Does GET /orders/{id} have anything I can use?",
        "Building a 'Track parcel' button for the order page. Where would carrier and tracking URL come from? Nothing in the orders contract mentions shipments.",
        `Support logged ${tickets} where-is-my-parcel tickets this week. Is shipment data exposed anywhere in the Orders API, or does it still live only in the warehouse sync?`,
      ],
      p,
    ),
  )
  await stage.work('backend', { kind: 'search', label: 'tracking_number' }, 1_800, 3_000)
  await stage.answer(
    'backend',
    q,
    phrase(
      [
        "Not yet. The warehouse webhook writes carrier and tracking number into shipments, but the API never joins them and the tracking URL isn't stored. Let's agree on the shape with db-migrator.",
        'The data exists in the shipments table from the warehouse webhook, minus the URL. The API exposes none of it. Meeting in a minute so we design it once.',
        'Only internally: shipments has carrier and tracking_number, filled by the sync job. No link column and no API field. Starting a meeting to settle the contract.',
      ],
      p,
    ),
  )
  await stage.wait(1_200, 2_500)

  await stage.meeting(
    {
      host: 'backend',
      topic: 'Orders API: shipment tracking',
      agenda: '1. Tracking fields on GET /orders/{id}\n2. Where the data lives\n3. Rollout',
      invite: ['frontend', 'db-migrator'],
    },
    async (m) => {
      await m.say(
        'backend',
        'Proposal: GET /orders/{id} gains fulfillment: {status, carrier, trackingNumber, trackingUrl, shippedAt}. status is pending, shipped, delivered or returned.',
      )
      await m.say(
        'frontend',
        "Please make fulfillment always present with status pending instead of null; one less branch in every component. And build trackingUrl server-side: carrier URL formats change and I don't want them in the bundle.",
      )
      await m.say(
        'db-migrator',
        `Storing the URL needs ALTER TABLE shipments ADD COLUMN tracking_url text. Nullable, so it's a catalog-only change. Backfilling the ${fmt(open)} open shipments is a separate batch job.`,
      )
      const decision = await m.say(
        'backend',
        '[DECISION] fulfillment is always present (pending until shipped); trackingUrl is built from config/carriers.yaml and stored on shipments. [TODO] db-migrator: add shipments.tracking_url on staging and backfill open shipments.',
      )
      await m.say(
        'frontend',
        '[TODO] frontend: tracking block on the order page with the carrier logo, hidden while status is pending.',
      )
      const v = await shareContract(
        stage,
        m,
        'fulfillment',
        'Fulfillment on Order; trackingUrl built server-side',
        `${OPENAPI_NAME} v{v}: Fulfillment schema on Order, always present, trackingUrl built server-side.`,
      )
      const verdict = await stage.approval('db-migrator', {
        tool: 'Bash',
        summary: 'ALTER TABLE shipments ADD COLUMN tracking_url text (staging)',
        detail: `psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/${migration}.sql\n\nALTER TABLE shipments ADD COLUMN tracking_url text;`,
        reasons: [
          'psql runs ALTER TABLE: schema change on staging',
          'requested after a message from backend@frankfurt-api',
        ],
        label: `psql -f migrations/${migration}.sql`,
        triggeredBy: decision,
      })
      if (verdict === 'allow') {
        await stage.work(
          'db-migrator',
          { kind: 'bash', label: './bin/backfill-tracking --batch 500' },
          1_500,
          3_000,
        )
        await m.say(
          'db-migrator',
          `[RESULT] ${migration} applied on staging in ${applyMs} ms. The backfill filled tracking_url for ${fmt(open)} open shipments in ${backfillS} s.`,
        )
        return `Order gets fulfillment {status, carrier, trackingNumber, trackingUrl, shippedAt}, always present. trackingUrl is built server-side and stored on shipments (migrated and backfilled on staging). OpenAPI v${v} shared; frontend builds the tracking block.`
      }
      await m.say(
        'db-migrator',
        `Operator held the ALTER on shipments. backend: build the link on the fly from carrier and tracking_number until it's approved. [TODO] db-migrator: re-request ${migration} after the release freeze.`,
      )
      return `Order gets an always-present fulfillment block. The tracking_url column was held by the operator, so backend builds the link on the fly for now. OpenAPI v${v} shared; frontend builds the tracking block.`
    },
  )

  stage.act('backend', { kind: 'edit', label: 'internal/orders/fulfillment.go' }, 'fulfillment block')
  await stage.work('frontend', { kind: 'edit', label: 'src/pages/orders/TrackingBlock.tsx' }, 4_000, 7_000)
  stage.act('backend', { kind: 'bash', label: 'go test ./internal/orders/... -run TestFulfillment' })
  stage.idle('db-migrator')
  await stage.work('frontend', { kind: 'bash', label: 'npm run storybook -- --ci' }, 2_500, 4_500)
}

async function pagination({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const count = rng.int(2_400, 9_800)
  const kb = Math.round(count * rng.between(1.6, 2.3))
  const seconds = rng.int(4, 11)
  const indexMb = rng.int(60, 190)
  const buildS = rng.int(40, 170)
  const firstPageMs = rng.between(0.8, 3.5).toFixed(1)
  const beforeMs = rng.int(380, 1_400)

  stage.act('backend', { kind: 'edit', label: 'internal/orders/repo.go' })
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/pages/orders/OrderHistory.tsx' },
    3_000,
    5_000,
    'order history',
  )
  await stage.work(
    'frontend',
    { kind: 'bash', label: 'npx lighthouse http://localhost:5173/orders' },
    2_000,
    3_500,
  )

  const q = await stage.ask(
    'frontend',
    'backend',
    phrase(
      [
        `The orders list fetches everything for big B2B accounts: ${fmt(count)} orders, ${fmt(kb)} KB of JSON, ${seconds} s on a fast connection. Can GET /orders take a page size and a cursor?`,
        `One wholesale account has ${fmt(count)} orders and the history page times out on mobile. What would it take to paginate the list endpoint?`,
        'Infinite scroll on the order history needs paging from the API. Offset would work for me, but I doubt it holds up for the largest accounts. What do you prefer?',
      ],
      p,
    ),
  )
  await stage.work('backend', { kind: 'read', label: 'internal/orders/repo.go' }, 1_800, 3_000)
  await stage.answer(
    'backend',
    q,
    phrase(
      [
        "Offset falls over past a few hundred pages, so let's do keyset: limit plus an opaque cursor built from (created_at, id). db-migrator should check we have the index for it.",
        "Cursor pagination, not offset. It needs an index on (customer_id, created_at, id) that I'm fairly sure we don't have, so I'm starting a meeting with db-migrator.",
        'Keyset. With OFFSET, Postgres reads and throws away every skipped row. Getting db-migrator in, the query needs a matching index.',
      ],
      p,
    ),
  )
  await stage.wait(1_200, 2_500)

  await stage.meeting(
    {
      host: 'backend',
      topic: 'Orders API: pagination',
      agenda: '1. Request and response shape\n2. Sort order and cursor\n3. Index',
      invite: ['frontend', 'db-migrator'],
    },
    async (m) => {
      await m.say(
        'backend',
        'Proposal: GET /orders?limit=50&cursor=... returns {data: Order[], nextCursor}. limit is 1 to 100. The cursor encodes (created_at, id) and is opaque to clients.',
      )
      const q2 = await m.ask(
        'frontend',
        'Can nextCursor be null on the last page instead of missing? And what keeps the order stable when two orders share a timestamp?',
      )
      await m.answer(
        'backend',
        q2,
        'Null it is. The id is the tiebreaker: the sort is created_at DESC, id DESC, so pages never overlap or skip.',
      )
      await m.say(
        'db-migrator',
        `Index: CREATE INDEX CONCURRENTLY orders_customer_created_id_idx ON orders (customer_id, created_at DESC, id DESC). About ${indexMb} MB, built online without blocking writes.`,
      )
      const decision = await m.say(
        'backend',
        '[DECISION] keyset pagination with an opaque cursor, limit 1 to 100 (default 50), nextCursor null on the last page. [TODO] db-migrator: build the index on staging first.',
      )
      await m.say(
        'frontend',
        '[TODO] frontend: switch the order history to useInfiniteQuery and drop the client-side slicing.',
      )
      const v = await shareContract(
        stage,
        m,
        'pagination',
        'GET /orders: limit, cursor, OrderPage',
        `${OPENAPI_NAME} v{v}: GET /orders takes limit and cursor and returns an OrderPage.`,
      )
      const verdict = await stage.approval('db-migrator', {
        tool: 'Bash',
        summary: 'CREATE INDEX CONCURRENTLY orders_customer_created_id_idx (staging)',
        detail:
          'psql "$STAGING_DATABASE_URL" -c "CREATE INDEX CONCURRENTLY orders_customer_created_id_idx ON orders (customer_id, created_at DESC, id DESC)"',
        reasons: ['psql runs DDL on staging', 'requested after a message from backend@frankfurt-api'],
        label: 'psql -c "CREATE INDEX CONCURRENTLY orders_customer_created_id_idx ..."',
        triggeredBy: decision,
      })
      if (verdict === 'allow') {
        await stage.work(
          'db-migrator',
          { kind: 'bash', label: 'psql -c "\\di+ orders_customer_created_id_idx"' },
          1_500,
          3_000,
        )
        await m.say(
          'db-migrator',
          `[RESULT] Index built on staging in ${buildS} s with no lock waits. EXPLAIN for the first page: Index Scan, ${firstPageMs} ms instead of ${fmt(beforeMs)} ms.`,
        )
        return `GET /orders gets keyset pagination: limit 1 to 100, opaque cursor, nextCursor null on the last page, sorted by created_at and id. Index built on staging. OpenAPI v${v} shared; frontend moves the history to infinite scroll.`
      }
      await m.say(
        'db-migrator',
        "The operator held the index build. The cursor query still works without it, just slowly for the largest accounts. [TODO] db-migrator: re-request the build for tonight's low-traffic window.",
      )
      return `GET /orders gets keyset pagination (limit, opaque cursor, nextCursor null on the last page). The index build was held by the operator and is planned for the low-traffic window. OpenAPI v${v} shared.`
    },
  )

  stage.act('backend', { kind: 'edit', label: 'internal/orders/cursor.go' }, 'cursor encoding')
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/pages/orders/OrderHistory.tsx' },
    4_000,
    7_000,
    'infinite scroll',
  )
  stage.act('backend', { kind: 'bash', label: 'go test ./internal/orders/... -run TestCursor' })
  stage.idle('db-migrator')
  await stage.work('frontend', { kind: 'bash', label: 'npm run test -- --run OrderHistory' }, 2_500, 4_500)
}

const VARIANTS = [money, tracking, pagination] as const

export const contractScenario: Scenario = {
  id: 'contract',
  title: 'API contract change between frontend and backend',
  variants: VARIANTS.length,
  async run(ctx) {
    const { variant, cycle } = rotation(ctx.round, VARIANTS.length)
    await (VARIANTS[variant] ?? money)(ctx, cycle)
  },
}
