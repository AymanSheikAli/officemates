import { currencyBackfill, dropColumnMigration, partialIndexMigration, SQL_MIME } from '../artifacts'
import { phrase, rotation, type Scenario, type ScenarioContext } from '../stage'
import { fmt } from './util'

/** A database migration the operator has to approve before it touches production. */

async function openOrdersIndex({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const rows = rng.int(1_100_000, 3_200_000)
  const pct = rng.int(2, 7)
  const p95 = rng.int(640, 1_300)
  const p95prod = Math.round(p95 * rng.between(1.2, 1.6))
  const after = rng.int(18, 46)
  const mb = rng.int(9, 38)
  const buildS = rng.int(25, 95)
  const scanMs = rng.int(420, 980)
  const migration = stage.world.nextMigration('orders_open_created_idx')

  stage.act('db-migrator', {
    kind: 'bash',
    label: 'psql -c "select * from pg_stat_user_indexes where relname = \'orders\'"',
  })
  await stage.work(
    'backend',
    { kind: 'bash', label: 'go test -bench ListOpenOrders ./internal/orders' },
    3_000,
    5_000,
    'slow open-orders list',
  )
  await stage.work('backend', { kind: 'read', label: 'internal/orders/repo.go' }, 1_500, 2_500)

  const q = await stage.ask(
    'backend',
    'db-migrator',
    phrase(
      [
        `GET /orders?status=open is at ${fmt(p95)} ms p95 on staging since the bulk import. Is there an index covering status and created_at?`,
        `The open-orders dashboard query got slow: ${fmt(p95)} ms p95 on staging and ${fmt(p95prod)} ms in production. Can you check what the planner does with it?`,
        `Since we imported ${fmt(rows)} legacy orders, listing open ones takes ${fmt(p95)} ms at p95. Do we lack an index, or is the planner choosing badly?`,
      ],
      p,
    ),
  )
  await stage.work(
    'db-migrator',
    { kind: 'bash', label: 'psql -c "EXPLAIN ANALYZE SELECT ... WHERE status = \'open\'"' },
    2_000,
    3_500,
  )
  await stage.answer(
    'db-migrator',
    q,
    phrase(
      [
        `No covering index: EXPLAIN shows a sequential scan over ${fmt(rows)} rows. Only orders_pkey and orders_customer_id_idx exist. Open orders are ${pct}% of the table, so a partial index would be small.`,
        `The planner has no choice. Nothing indexes status, so it reads all ${fmt(rows)} rows and sorts them. A partial index on open orders removes both the scan and the sort.`,
        `Seq scan plus a top-N sort, ${scanMs} ms on staging. With only ${pct}% of orders open, a partial index is the cheap fix. Let's review it together.`,
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'db-migrator',
      topic: 'Index for open orders',
      agenda: 'Index shape, migration mechanics, production rollout',
      invite: ['backend', 'reviewer'],
    },
    async (m) => {
      await m.say(
        'db-migrator',
        `Plan: CREATE INDEX CONCURRENTLY orders_open_created_idx ON orders (created_at DESC, id DESC) WHERE status = 'open'. About ${mb} MB, builds without blocking writes.`,
      )
      const q2 = await m.ask(
        'backend',
        'The list paginates with (created_at, id) as the cursor. Will the planner use the index for the cursor condition too?',
      )
      await m.answer(
        'db-migrator',
        q2,
        'Yes: the row comparison (created_at, id) < ($1, $2) matches the index order, so every page is an index range scan.',
      )
      await m.say(
        'reviewer',
        "CONCURRENTLY can't run inside a transaction and our migrate tool wraps each file in one. [TODO] db-migrator: give it its own file with the no-transaction marker and a DROP INDEX CONCURRENTLY down step.",
      )
      const decision = await m.say(
        'db-migrator',
        '[DECISION] partial index on open orders, built concurrently: staging today, production once approved.',
      )
      await m.share('db-migrator', {
        name: `${migration}.sql`,
        mime: SQL_MIME,
        content: partialIndexMigration(migration),
        note: 'partial index, no-transaction',
        text: `${migration}.sql v{v}: up and down steps, marked no-transaction.`,
      })
      await stage.work(
        'db-migrator',
        { kind: 'bash', label: `migrate -path . -database "$STAGING_DATABASE_URL" up 1` },
        1_500,
        3_000,
      )
      const verdict = await stage.approval('db-migrator', {
        tool: 'Bash',
        summary: 'CREATE INDEX CONCURRENTLY orders_open_created_idx on production',
        detail: `migrate -path migrations -database "$PRODUCTION_DATABASE_URL" up 1\n\n-- ${migration}.sql\nCREATE INDEX CONCURRENTLY IF NOT EXISTS orders_open_created_idx ON orders (created_at DESC, id DESC) WHERE status = 'open';`,
        reasons: [
          'migrate up runs DDL against the production database',
          'requested after a message from backend@frankfurt-api',
        ],
        label: 'migrate -database "$PRODUCTION_DATABASE_URL" up 1',
        triggeredBy: decision,
      })
      if (verdict === 'allow') {
        await m.say(
          'db-migrator',
          `[RESULT] Built on production in ${buildS} s, no lock waits, ${mb} MB. p95 for status=open went from ${fmt(p95prod)} ms to ${after} ms.`,
        )
        await m.say(
          'backend',
          '[TODO] backend: remove the 30 s in-memory cache we added as a stopgap in ListOpenOrders.',
        )
        return `Open-orders list was a seq scan. Partial index orders_open_created_idx (created_at, id) WHERE status = 'open' is live on staging and production; p95 ${fmt(p95prod)} ms -> ${after} ms. backend drops the stopgap cache.`
      }
      await m.say(
        'db-migrator',
        'The operator held the production build. It stays on staging; production waits for the low-traffic window. [TODO] db-migrator: re-request at 02:00 UTC.',
      )
      return `Partial index for open orders agreed and live on staging. The production build was held by the operator and is planned for 02:00 UTC.`
    },
  )

  stage.act('backend', { kind: 'edit', label: 'internal/orders/cache.go' }, 'removing the stopgap cache')
  await stage.work(
    'db-migrator',
    { kind: 'bash', label: 'psql -c "\\di+ orders_open_created_idx"' },
    2_500,
    4_000,
  )
  stage.idle('db-migrator')
  stage.act('reviewer', { kind: 'bash', label: 'gh pr diff --name-only' })
  await stage.work('backend', { kind: 'bash', label: 'go test ./internal/orders/... -count=1' }, 3_000, 5_000)
}

async function currency({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const gbp = rng.int(2_000, 9_000)
  const chf = rng.int(800, 4_000)
  const usd = rng.int(100, 900)
  const total = gbp + chf + usd
  const batch = rng.pick([2_000, 5_000, 10_000])
  const batches = Math.ceil(total / batch)
  const minutes = rng.int(2, 9)
  const seconds = rng.int(0, 59)
  const lag = rng.int(40, 260)

  stage.act('db-migrator', {
    kind: 'bash',
    label: 'psql -c "select currency, count(*) from orders group by 1"',
  })
  await stage.work(
    'backend',
    { kind: 'read', label: 'internal/exports/finance.go' },
    3_000,
    5_000,
    'currency in exports',
  )

  const q = await stage.ask(
    'backend',
    'db-migrator',
    phrase(
      [
        `Exports read orders.currency now, but ${fmt(total)} historical orders still carry the EUR default although they were paid in GBP, CHF or USD. Can we backfill from payments?`,
        `Finance found invoices showing EUR for ${fmt(total)} orders that were paid in other currencies. payments has the right value; can we copy it over safely?`,
        `Before currency becomes the source of truth, old orders need correcting: ${fmt(total)} rows still hold the column default. How would you backfill them?`,
      ],
      p,
    ),
  )
  await stage.work(
    'db-migrator',
    { kind: 'bash', label: 'psql -f scripts/dry_run_currency.sql' },
    2_000,
    3_500,
  )
  await stage.answer(
    'db-migrator',
    q,
    phrase(
      [
        `Yes, from payments.currency where the payment succeeded. One big UPDATE would lock too much, so I'll go in batches of ${fmt(batch)} keyed by id with a short pause between them.`,
        `Doable. Join payments on order_id, succeeded payments only, and update ${fmt(batch)} ids at a time so replication lag stays flat.`,
        `A batched UPDATE from payments, ${fmt(batch)} rows per batch in id order, after a dry-run count. It writes to production, so it needs approval first.`,
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'db-migrator',
      topic: 'Currency backfill',
      agenda: 'Dry-run numbers, safety while invoices run, rollback',
      invite: ['backend', 'reviewer'],
    },
    async (m) => {
      await m.say(
        'db-migrator',
        `Dry run on a production snapshot: ${fmt(total)} orders differ from their payment currency (${fmt(gbp)} GBP, ${fmt(chf)} CHF, ${fmt(usd)} USD). No order has two succeeded payments in different currencies.`,
      )
      const q2 = await m.ask(
        'backend',
        'Invoices read orders.currency directly. Do we need to freeze invoice generation while it runs, or can an invoice come out half-corrected?',
      )
      await m.answer(
        'db-migrator',
        q2,
        `No freeze needed. Each batch commits on its own and touches whole orders, so an invoice sees the old or the new currency, never a mix. About ${minutes} minutes in total.`,
      )
      await m.say(
        'reviewer',
        'Please log every changed id so the change is reversible. [TODO] db-migrator: write order id, old and new currency to currency_backfill_audit.',
      )
      const decision = await m.say(
        'db-migrator',
        `[DECISION] batched backfill of ${fmt(batch)} rows, succeeded payments only, with an audit table for rollback.`,
      )
      await m.share('db-migrator', {
        name: 'backfill_orders_currency.sql',
        mime: SQL_MIME,
        content: currencyBackfill(batch),
        note: `batches of ${batch}, audit table`,
        text: 'backfill_orders_currency.sql v{v}: one batch of the backfill plus the audit table.',
      })
      const verdict = await stage.approval('db-migrator', {
        tool: 'Bash',
        summary: `Backfill orders.currency from payments on production (${fmt(total)} rows)`,
        detail: `./bin/run-batches --database "$PRODUCTION_DATABASE_URL" --sql backfill_orders_currency.sql --sleep 200ms\n\nUpdates ${fmt(total)} orders in ${batches} batches of ${fmt(batch)}. Every change is logged to currency_backfill_audit.`,
        reasons: [
          'writes to the production database',
          'requested after a message from backend@frankfurt-api',
        ],
        label: './bin/run-batches --database "$PRODUCTION_DATABASE_URL"',
        triggeredBy: decision,
      })
      if (verdict === 'allow') {
        await stage.work(
          'db-migrator',
          { kind: 'bash', label: './bin/run-batches --sql backfill_orders_currency.sql' },
          2_500,
          4_000,
        )
        await m.say(
          'db-migrator',
          `[RESULT] Backfill done: ${fmt(total)} rows in ${batches} batches, ${minutes} min ${seconds} s, replication lag peaked at ${lag} ms. Audit table has ${fmt(total)} entries.`,
        )
        await m.say(
          'backend',
          '[TODO] backend: drop the payments fallback in the finance export now that orders.currency is correct.',
        )
        return `${fmt(total)} orders had the EUR default but other payment currencies. Backfilled from payments in batches of ${fmt(batch)} with an audit table; done on production. backend removes the export fallback.`
      }
      await m.say(
        'db-migrator',
        'The operator stopped the production backfill; nothing was written. The dry-run report stays attached. [TODO] backend: keep reading payments.currency in exports until it runs.',
      )
      return 'Backfill plan agreed (batches, succeeded payments only, audit table). The production run was declined by the operator; exports keep reading payments.currency until it is approved.'
    },
  )

  stage.act('backend', { kind: 'edit', label: 'internal/exports/finance.go' }, 'exports read orders.currency')
  await stage.work(
    'db-migrator',
    { kind: 'bash', label: 'psql -c "select count(*) from currency_backfill_audit"' },
    2_500,
    4_000,
  )
  stage.idle('db-migrator')
  stage.act('reviewer', { kind: 'read', label: 'internal/exports/finance_test.go' })
  await stage.work('backend', { kind: 'bash', label: 'go test ./internal/exports/...' }, 3_000, 5_000)
}

async function dropColumn({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const days = rng.int(21, 45)
  const rows = rng.int(1_100_000, 3_200_000)
  const dropMs = rng.int(4, 30)
  const migration = stage.world.nextMigration('drop_orders_total_cents')

  stage.act('db-migrator', {
    kind: 'bash',
    label: 'psql -c "select calls from pg_stat_statements where query ilike \'%total_cents%\'"',
  })
  await stage.work('backend', { kind: 'search', label: 'total_cents' }, 3_000, 5_000, 'v2 cleanup')

  const q = await stage.ask(
    'backend',
    'db-migrator',
    phrase(
      [
        `API v2 shipped ${days} days ago and nothing in our services reads total_cents any more as far as I can see. Can we drop the column?`,
        'The total_cents deprecation window is over. Before I delete the last reference in the serializer: what do you need to drop the column itself?',
        "Can you check pg_stat_statements for anything still touching orders.total_cents? I'd like it gone this week now that v2 is out.",
      ],
      p,
    ),
  )
  await stage.work(
    'db-migrator',
    { kind: 'bash', label: 'psql -c "select calls from pg_stat_statements ..."' },
    2_000,
    3_500,
  )
  await stage.answer(
    'db-migrator',
    q,
    phrase(
      [
        'pg_stat_statements shows no reads of total_cents since the finance export moved to total_amount last night, and that run was clean. The drop itself is instant.',
        "Last caller was the finance CSV export, and it switched to total_amount yesterday. Since then: zero reads. We're good to go once someone approves it.",
        `Checked ${days} days of pg_stat_statements: only the finance export used it, and it moved yesterday. Dropping is a catalog change; the table is not rewritten.`,
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'backend',
      topic: 'Drop orders.total_cents',
      agenda: 'Remaining readers, order of operations, rollback',
      invite: ['db-migrator', 'reviewer'],
    },
    async (m) => {
      await m.say(
        'backend',
        'Goal: remove total_cents for good. Since v2 every API path reads total.amount; the finance export was the last reader and moved yesterday.',
      )
      await m.say(
        'reviewer',
        'I grepped all repos: total_cents only survives in two shop-web fixtures that nobody imports. [TODO] reviewer: delete them and add total_cents to the forbidden-identifiers lint.',
      )
      await m.say(
        'db-migrator',
        `ALTER TABLE orders DROP COLUMN total_cents marks the column dropped in the catalog, no rewrite of the ${fmt(rows)} rows. The down step re-adds it and fills it from total_amount.`,
      )
      const decision = await m.say(
        'backend',
        '[DECISION] drop total_cents now that the export runs clean on total_amount. [TODO] db-migrator: run the drop on production after approval.',
      )
      await m.share('db-migrator', {
        name: `${migration}.sql`,
        mime: SQL_MIME,
        content: dropColumnMigration(migration),
        note: 'drop deprecated column, with down step',
        text: `${migration}.sql v{v}: drop with a down step that restores the values.`,
      })
      const verdict = await stage.approval('db-migrator', {
        tool: 'Bash',
        summary: 'ALTER TABLE orders DROP COLUMN total_cents on production',
        detail: `migrate -path migrations -database "$PRODUCTION_DATABASE_URL" up 1\n\n-- ${migration}.sql\nALTER TABLE orders DROP COLUMN IF EXISTS total_cents;`,
        reasons: [
          'destructive schema change on production (DROP COLUMN)',
          'requested after a message from backend@frankfurt-api',
        ],
        label: 'migrate -database "$PRODUCTION_DATABASE_URL" up 1',
        triggeredBy: decision,
      })
      if (verdict === 'allow') {
        await m.say(
          'db-migrator',
          `[RESULT] Dropped on production in ${dropMs} ms. Nightly export and the API smoke tests ran clean afterwards.`,
        )
        return 'orders.total_cents is gone from production. The finance export reads total_amount; stale fixtures get deleted and the lint forbids the old name.'
      }
      await m.say(
        'db-migrator',
        `The operator kept the column for now; ${migration} is merged but not applied. [TODO] db-migrator: re-request after the quarter-end close.`,
      )
      return `Agreed to drop orders.total_cents; nothing reads it any more. The production drop was declined by the operator and waits until after the quarter-end close.`
    },
  )

  stage.act('reviewer', { kind: 'edit', label: '.eslintrc.cjs' }, 'forbid total_cents')
  await stage.work('backend', { kind: 'edit', label: 'internal/orders/serializer.go' }, 3_000, 5_000)
  stage.idle('db-migrator')
  await stage.work('backend', { kind: 'bash', label: 'make openapi-lint' }, 2_500, 4_000)
}

const VARIANTS = [openOrdersIndex, currency, dropColumn] as const

export const migrationScenario: Scenario = {
  id: 'migration',
  title: 'Database migration that needs approval',
  variants: VARIANTS.length,
  async run(ctx) {
    const { variant, cycle } = rotation(ctx.round, VARIANTS.length)
    await (VARIANTS[variant] ?? openOrdersIndex)(ctx, cycle)
  },
}
