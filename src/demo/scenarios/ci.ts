import { DIFF_MIME, doubleCouponDiff, SQL_MIME, sequenceMigration, timezoneDiff } from '../artifacts'
import type { AgentName } from '../cast'
import { type Decision, phrase, rotation, type Scenario, type ScenarioContext, type Stage } from '../stage'
import { fmt, minSec } from './util'

/** Failing CI on main, diagnosed with the reviewer and fixed by the owner. */

async function mergeWithApproval(stage: Stage, pr: number, title: string, passed: number): Promise<Decision> {
  return stage.approval('reviewer', {
    tool: 'Bash',
    summary: `gh pr merge ${pr} --squash --delete-branch`,
    detail: `gh pr merge ${pr} --squash --delete-branch\n\nMerges "${title}" into main.\nChecks: ${fmt(passed)} passed, 0 failed.`,
    reasons: ['gh pr merge writes to the main branch'],
    label: `gh pr merge ${pr} --squash`,
  })
}

async function coupon({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const run = stage.world.nextCiRun()
  const rerun = stage.world.nextCiRun()
  const sha = stage.world.sha()
  const mergeSha = stage.world.sha()
  const pr = stage.world.nextPr()
  const pct = rng.pick([10, 15, 20])
  const base = rng.pick([60, 80, 100, 120])
  const expected = (base * (1 - pct / 100)).toFixed(2)
  const got = (base * (1 - pct / 100) ** 2).toFixed(2)
  const pgWait = rng.int(14, 31)
  const passed = rng.int(380, 470)
  const duration = minSec(rng.int(190, 300))

  stage.act('frontend', { kind: 'edit', label: 'src/checkout/ShippingStep.tsx' })
  await stage.work(
    'reviewer',
    { kind: 'bash', label: `gh run view ${run} --log-failed` },
    3_000,
    5_000,
    'main is red',
  )
  await stage.work(
    'reviewer',
    { kind: 'bash', label: `git bisect run npm test -- --run useCart` },
    2_000,
    3_500,
  )

  const q = await stage.ask(
    'reviewer',
    'frontend',
    phrase(
      [
        `CI run ${run} on main went red after ${sha}: useCart.test.ts 'applies a coupon once' expected ${expected}, received ${got}. The coupon looks applied twice. git blame points at your memo change, can you take it?`,
        `main is red since ${sha}. In checkout/useCart.test.ts the subtotal should be ${expected} but comes out ${got}, so the ${pct}% coupon compounds. Is this from the useMemo refactor?`,
        `Run ${run}, job unit-web: a ${pct}% coupon on a ${base}.00 cart now ends at ${got} instead of ${expected}. Bisect names ${sha} as the first bad commit, and that one is yours.`,
      ],
      p,
    ),
  )
  await stage.work('frontend', { kind: 'bash', label: `git show ${sha} --stat` }, 1_500, 2_500)
  await stage.work('frontend', { kind: 'read', label: 'src/checkout/useCart.ts' }, 1_500, 3_000)
  await stage.answer(
    'frontend',
    q,
    phrase(
      [
        "Yes, that's mine. Since the memo change, applyCoupon runs inside the effect that recalculates items, so every item update applies it again. Fixing it now.",
        'Confirmed, my refactor: the discount gets applied to a subtotal that already includes it whenever the cart re-renders with new items. Patch in a few minutes.',
        'Mine. Bisect is right: the effect now depends on the discounted subtotal, so the coupon compounds on each render. On it.',
      ],
      p,
    ),
  )
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/checkout/useCart.ts' },
    2_500,
    4_500,
    'double coupon',
  )
  stage.act('frontend', { kind: 'bash', label: 'npm run test -- --run useCart' })

  await stage.meeting(
    {
      host: 'reviewer',
      topic: 'CI red on main',
      agenda: `Failing jobs in run ${run}, owners, fixes, merge plan`,
      invite: ['frontend', 'backend'],
    },
    async (m) => {
      await m.say(
        'reviewer',
        `Two failures in run ${run}: the coupon test, and orders.e2e.ts timing out on GET /orders?status=open. I'd like both owners to confirm causes before I re-run.`,
      )
      await m.say(
        'backend',
        `The e2e one is unrelated to the coupon. The Postgres service container pulls postgres:16-alpine and now needs ${pgWait} s before it accepts connections, longer than our fixed sleep. I'll pin 16.4 and wait on pg_isready.`,
      )
      await m.say(
        'frontend',
        'Coupon root cause: useCart computed the discount client-side from a subtotal that already had it. [DECISION] discounts come from the API only; the cart renders what POST /cart/quote returns.',
      )
      await m.say(
        'reviewer',
        '[TODO] frontend: remove applyCoupon from useCart and add a regression test for double application. [TODO] backend: pin postgres:16.4 in ci/compose.yaml and gate on pg_isready.',
      )
      await m.share('frontend', {
        name: 'fix-double-coupon.diff',
        mime: DIFF_MIME,
        content: doubleCouponDiff(sha),
        note: 'useCart: stop re-applying the coupon',
        text: 'fix-double-coupon.diff v{v}: removes applyCoupon from useCart and adds the regression test.',
      })
      await stage.work('backend', { kind: 'edit', label: 'ci/compose.yaml' }, 1_500, 3_000)
      await stage.work('reviewer', { kind: 'bash', label: `gh run watch ${rerun}` }, 2_500, 4_000)
      await m.say(
        'reviewer',
        `[RESULT] Re-run ${rerun} on fix/double-coupon: ${fmt(passed)} passed, 0 failed in ${duration}. The e2e job is green with the pinned image too.`,
      )
      const verdict = await mergeWithApproval(stage, pr, 'Fix double coupon in useCart', passed)
      if (verdict === 'allow') {
        await m.say('reviewer', `Merged #${pr} into main as ${mergeSha}. Release notes updated under Fixes.`)
        return `Coupon applied twice by useCart (client-side math); discounts now come from the API only. e2e timeout was the unpinned Postgres image, now 16.4 with pg_isready. Re-run green, #${pr} merged.`
      }
      await m.say(
        'reviewer',
        `The operator wants to hold the merge. #${pr} stays approved and green; I'll merge it after the release cut.`,
      )
      return `Coupon applied twice by useCart; discounts now come from the API only. Postgres pinned to 16.4 for e2e. Re-run green; the merge of #${pr} is on hold per the operator.`
    },
  )

  stage.act('backend', { kind: 'bash', label: 'docker compose -f ci/compose.yaml up -d db' })
  await stage.work('frontend', { kind: 'bash', label: 'npm run test -- --run src/checkout' }, 3_000, 5_000)
  stage.act('reviewer', { kind: 'bash', label: 'gh pr list --search "review-requested:@me"' })
  await stage.work('frontend', { kind: 'edit', label: 'src/checkout/CartSummary.tsx' }, 3_000, 5_000)
}

async function orderNumbers({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const run = stage.world.nextCiRun()
  const failures = rng.int(3, 6)
  const runs = rng.int(28, 60)
  const goroutines = rng.pick([16, 32, 64])
  const start = rng.int(100_600, 104_900)
  const applyMs = rng.int(9, 40)
  const migration = stage.world.nextMigration('orders_number_seq')

  stage.act('backend', { kind: 'edit', label: 'internal/orders/create.go' })
  await stage.work(
    'reviewer',
    { kind: 'bash', label: 'gh run list --workflow ci.yml --status failure' },
    3_000,
    5_000,
    'flaky test hunt',
  )
  await stage.work('reviewer', { kind: 'search', label: 'TestCreateOrderConcurrent' }, 1_500, 2_500)

  const q = await stage.ask(
    'reviewer',
    'backend',
    phrase(
      [
        `TestCreateOrderConcurrent failed in ${failures} of the last ${runs} runs on main, most recently run ${run}: duplicate key value violates unique constraint orders_number_key. It passes on retry. Can you look?`,
        `Flaky test report for internal/orders: TestCreateOrderConcurrent, ${failures}/${runs} recent runs, always 'duplicate key value violates unique constraint orders_number_key'. Is order number generation racy?`,
        `Run ${run} failed only on TestCreateOrderConcurrent with a unique violation on orders.number. Third time this week. I'd rather fix it than add a retry; any idea?`,
        `Quarantine candidate? TestCreateOrderConcurrent broke ${failures} builds since Monday, every time on orders_number_key. Before I mark it flaky: do you think the code is wrong?`,
        `Two PRs got blocked today by the same red test, TestCreateOrderConcurrent (${failures} hits in ${runs} runs). The constraint orders_number_key keeps firing. Who owns order numbering?`,
      ],
      p,
    ),
  )
  await stage.work('backend', { kind: 'read', label: 'internal/orders/number.go' }, 1_800, 3_000)
  await stage.answer(
    'backend',
    q,
    phrase(
      [
        "It's real, not flaky: NextOrderNumber reads max(number) + 1 without a lock, so two concurrent creates can pick the same number. The test just happens to hit it.",
        'Yes, racy. Numbers come from SELECT max(number) + 1 inside the insert transaction; two transactions see the same max. Production has the bug too, it is just rarer there.',
        'Looked into it: max(number) + 1 under READ COMMITTED. Overlapping inserts collide. The fix belongs in the schema, so db-migrator should be part of this.',
        "Don't quarantine it, the code is wrong. Order numbering takes the highest existing number and adds one, with no locking, and parallel checkouts can collide on it.",
        'I own it, and the test is right. Concurrent orders compute the next number from the same snapshot of the table. Schema-level fix incoming; pulling in db-migrator.',
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'reviewer',
      topic: 'Flaky TestCreateOrderConcurrent',
      agenda: 'Root cause, schema fix, how the test proves it',
      invite: ['backend', 'db-migrator'],
    },
    async (m) => {
      await m.say(
        'reviewer',
        `Facts so far: ${failures} failures in ${runs} runs, always the unique violation on orders_number_key, only on the 4-core runners where the goroutines actually overlap.`,
      )
      await m.say(
        'backend',
        'Proposal: replace max(number) + 1 with a sequence. Numbers stay increasing; gaps are allowed, support confirmed nobody relies on them being contiguous.',
      )
      await m.say(
        'db-migrator',
        `CREATE SEQUENCE orders_number_seq START WITH ${start} OWNED BY orders.number, then the column default becomes nextval. Milliseconds, no table rewrite.`,
      )
      const decision = await m.say(
        'backend',
        `[DECISION] order numbers come from orders_number_seq; gaps are acceptable. [TODO] db-migrator: ${migration} with the sequence, staging first.`,
      )
      await m.say(
        'reviewer',
        `[TODO] backend: make the test assert ${goroutines} distinct numbers from ${goroutines} goroutines so the race can't hide again.`,
      )
      await m.share('db-migrator', {
        name: `${migration}.sql`,
        mime: SQL_MIME,
        content: sequenceMigration(migration, start),
        note: 'sequence for order numbers',
        text: `${migration}.sql v{v}: sequence for order numbers, with a down step.`,
      })
      const verdict = await stage.approval('db-migrator', {
        tool: 'Bash',
        summary: `CREATE SEQUENCE orders_number_seq and switch the orders.number default (staging)`,
        detail: `psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/${migration}.sql`,
        reasons: ['psql runs DDL on staging', 'requested after a message from backend@frankfurt-api'],
        label: `psql -f migrations/${migration}.sql`,
        triggeredBy: decision,
      })
      if (verdict === 'deny') {
        await m.say(
          'db-migrator',
          `Operator declined ${migration} for now. backend: wrap NextOrderNumber in an advisory lock as a stopgap. [TODO] db-migrator: re-request after the freeze.`,
        )
        return 'Order numbers race on max(number) + 1. Agreed fix: a sequence (gaps allowed). The migration was declined by the operator for now; backend adds an advisory lock as a stopgap.'
      }
      await stage.work(
        'db-migrator',
        { kind: 'bash', label: `psql -f migrations/${migration}.sql` },
        1_500,
        2_500,
      )
      await m.say(
        'db-migrator',
        `[RESULT] ${migration} applied on staging in ${applyMs} ms. ${goroutines} parallel creates gave ${goroutines} distinct numbers.`,
      )
      await stage.work(
        'reviewer',
        { kind: 'bash', label: 'go test ./internal/orders/... -run Concurrent -count=50' },
        2_000,
        3_500,
      )
      await m.say(
        'reviewer',
        '[RESULT] 50 consecutive runs of TestCreateOrderConcurrent against the new schema: 0 failures.',
      )
      return `Order numbers raced on max(number) + 1. Now from orders_number_seq (gaps allowed), applied on staging. Test asserts distinct numbers across ${goroutines} goroutines; 50 runs green.`
    },
  )

  stage.act('backend', { kind: 'edit', label: 'internal/orders/number.go' }, 'nextval instead of max+1')
  await stage.work('reviewer', { kind: 'bash', label: 'gh pr checks --watch' }, 3_000, 5_000)
  stage.idle('db-migrator')
  await stage.work('backend', { kind: 'bash', label: 'go test ./internal/orders/... -race' }, 3_000, 5_000)
}

async function timezones({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const run = stage.world.nextCiRun()
  const rerun = stage.world.nextCiRun()
  const sha = stage.world.sha()
  const pr = stage.world.nextPr()
  const failing = rng.int(3, 7)
  const day = rng.int(3, 27)
  const passed = rng.int(380, 470)
  const withDesigner: AgentName[] = ['frontend', 'designer']

  stage.act('frontend', { kind: 'edit', label: 'src/pages/account/Profile.tsx' })
  await stage.work(
    'reviewer',
    { kind: 'bash', label: `gh run view ${run} --log-failed` },
    3_000,
    5_000,
    'snapshot drift',
  )
  await stage.work(
    'reviewer',
    { kind: 'read', label: 'src/pages/orders/__snapshots__/OrderHistory.test.tsx.snap' },
    1_500,
    2_500,
  )

  const q = await stage.ask(
    'reviewer',
    'frontend',
    phrase(
      [
        `OrderHistory.test.tsx fails on CI but passes locally: the snapshot has '${day} Nov, 23:30' where CI renders '${day} Nov, 22:30'. CI runs in UTC. Does the date formatting use the machine timezone?`,
        `Snapshot mismatch in OrderHistory on run ${run}: every timestamp is one hour off. CI containers are UTC and your snapshot was written in Europe/Berlin. Can you take it?`,
        `Run ${run} has ${failing} snapshot failures in src/pages/orders, all timestamps shifted by an hour. Looks like a TZ dependency. Should I pin TZ in CI, or will you fix the formatter?`,
      ],
      p,
    ),
  )
  await stage.work('frontend', { kind: 'read', label: 'src/lib/formatDate.ts' }, 1_500, 3_000)
  await stage.answer(
    'frontend',
    q,
    phrase(
      [
        'Yes, formatDate uses the runtime timezone, which is Europe/Berlin on my laptop. The page should show the account timezone anyway, so the test is right to fail.',
        "Mine, and it's a real bug: we format with the browser zone instead of the account's. Pinning TZ in CI would just hide it. Fixing the formatter.",
        "Don't pin it, that hides the bug. formatDate should take the account timezone explicitly. I'll do it; quick meeting with designer about how we show the zone?",
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'reviewer',
      topic: 'Timezones in order history',
      agenda: `Snapshot failures in run ${run}; which timezone the UI shows`,
      invite: withDesigner,
    },
    async (m) => {
      await m.say(
        'reviewer',
        `${failing} snapshots fail in run ${run}, all off by one hour. Before we fix anything: which timezone should the order history show?`,
      )
      await m.say(
        'designer',
        "The account's timezone, with the abbreviation when it differs from the browser's, like '14 Nov, 23:30 CET'. Customers abroad got confused by silent conversions.",
      )
      await m.say(
        'frontend',
        '[DECISION] dates render in the account timezone via Intl.DateTimeFormat with timeZone set; the zone abbreviation shows only when it differs from the browser zone.',
      )
      await m.say(
        'reviewer',
        '[TODO] frontend: pass timeZone to formatDate everywhere and run one test job with TZ=Pacific/Auckland so zone bugs fail loudly.',
      )
      await m.share('frontend', {
        name: 'format-date-timezone.diff',
        mime: DIFF_MIME,
        content: timezoneDiff(sha),
        note: 'formatDate takes the account timezone',
        text: 'format-date-timezone.diff v{v}: formatDate takes the account timezone; OrderHistory passes it.',
      })
      await m.say(
        'designer',
        '[TODO] designer: document the zone abbreviation style on the DateTime page in Storybook.',
      )
      await stage.work('reviewer', { kind: 'bash', label: `gh run watch ${rerun}` }, 2_500, 4_000)
      await m.say(
        'reviewer',
        `[RESULT] Re-run ${rerun}: ${fmt(passed)} passed, 0 failed, including the new Auckland job.`,
      )
      const verdict = await mergeWithApproval(stage, pr, 'Format order dates in the account timezone', passed)
      if (verdict === 'allow') {
        await m.say('reviewer', `Merged #${pr}. The Auckland job is now required on main.`)
        return `Snapshots failed because dates used the machine timezone. Dates now render in the account timezone, abbreviation shown when it differs. Re-run green, #${pr} merged, Auckland job required.`
      }
      await m.say(
        'reviewer',
        `Holding #${pr} per the operator. It stays green and approved for the next merge window.`,
      )
      return `Dates now render in the account timezone (fix in format-date-timezone.diff). Re-run green; merging #${pr} is on hold per the operator.`
    },
  )

  stage.act('designer', { kind: 'edit', label: 'docs/patterns/DateTime.mdx' }, 'zone abbreviations')
  await stage.work(
    'frontend',
    { kind: 'bash', label: 'TZ=Pacific/Auckland npm run test -- --run src/pages' },
    3_000,
    5_000,
  )
  stage.act('reviewer', { kind: 'bash', label: 'gh api repos/:owner/shop/branches/main/protection' })
  await stage.work('frontend', { kind: 'edit', label: 'src/lib/formatDate.ts' }, 3_000, 5_000)
}

const VARIANTS = [coupon, orderNumbers, timezones] as const

export const ciScenario: Scenario = {
  id: 'ci',
  title: 'Failing CI fixed with the reviewer',
  variants: VARIANTS.length,
  async run(ctx) {
    const { variant, cycle } = rotation(ctx.round, VARIANTS.length)
    await (VARIANTS[variant] ?? coupon)(ctx, cycle)
  },
}
