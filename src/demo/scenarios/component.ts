import { emptyStateSpec, MARKDOWN_MIME, priceTagSpec, statusBadgeSpec } from '../artifacts'
import type { AgentName } from '../cast'
import { phrase, rotation, type Scenario, type ScenarioContext } from '../stage'
import { dec1 } from './util'

/** Designer and frontend agree on a component, sometimes with the reviewer checking accessibility. */

async function statusBadge({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const withReviewer = rng.chance(0.6)
  const contrast = dec1(rng.between(2.4, 3.6))
  const invite: AgentName[] = withReviewer ? ['frontend', 'reviewer'] : ['frontend']

  stage.act('frontend', { kind: 'edit', label: 'src/pages/orders/OrdersTable.tsx' })
  await stage.work(
    'designer',
    { kind: 'edit', label: 'src/components/StatusBadge/StatusBadge.stories.tsx' },
    3_000,
    5_000,
    'status badge',
  )
  await stage.work('designer', { kind: 'read', label: 'tokens/color.json' }, 1_500, 2_500)

  const q = await stage.ask(
    'designer',
    'frontend',
    phrase(
      [
        "Order status badge: I've drawn pending, paid, shipped and cancelled. Does the API send any other status I should design for?",
        'Before I finalize the status badge: which order statuses can actually reach the UI? Figma has four and I suspect that is not all of them.',
        "I'm about to publish StatusBadge in the design system. Can you list every order status the orders table renders today, including the rare ones?",
      ],
      p,
    ),
  )
  await stage.work('frontend', { kind: 'search', label: 'type OrderStatus =' }, 1_500, 2_500)
  await stage.answer(
    'frontend',
    q,
    phrase(
      [
        'Two more: refunded and partially_refunded. The orders table also needs a compact version; rows are 36 px tall.',
        'Six reach the UI: pending, paid, shipped, cancelled, refunded and partially_refunded. The last two come from the payments sync, so they are rare but real.',
        'From the OrderStatus union: pending, paid, shipped, cancelled, refunded, partially_refunded. The table needs a small size as well, its rows are tight.',
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'designer',
      topic: 'StatusBadge component',
      agenda: 'States, sizes, tokens, accessibility',
      invite,
    },
    async (m) => {
      await m.say(
        'designer',
        'Proposal: a pill with icon and label. md is 24 px tall, sm is 20 px for table rows. Colors come from the status tokens: success, info, warning, danger, neutral.',
      )
      const q2 = await m.ask(
        'frontend',
        "Does sm keep the icon? At 20 px the German label 'Teilweise erstattet' already fills the column.",
      )
      await m.answer('designer', q2, 'sm drops the icon; color and label carry the state. md keeps it.')
      if (withReviewer) {
        await m.say(
          'reviewer',
          `Warning text on the warning background is ${contrast}:1 with the current tokens.\n[TODO] designer: darken status.warning.fg until it passes 4.5:1 in both themes.`,
        )
      }
      await m.say(
        'designer',
        '[DECISION] Six states, two sizes (md with icon, sm without). Labels never truncate; the table column grows instead.',
      )
      await m.share('designer', {
        name: 'status-badge.spec.md',
        mime: MARKDOWN_MIME,
        content: statusBadgeSpec(contrast),
        note: 'states, tokens, sizes',
        text: 'status-badge.spec.md v{v}: states, tokens, sizes and accessibility rules.',
      })
      await m.say(
        'frontend',
        '[TODO] frontend: build StatusBadge in src/components with stories for all six states and replace the ad-hoc spans in OrdersTable.',
      )
      return `StatusBadge: six states mapped to status tokens, sizes md (icon) and sm (no icon), labels never truncate. Spec in status-badge.spec.md. frontend builds it and swaps OrdersTable${withReviewer ? '; designer fixes warning contrast' : ''}.`
    },
  )

  stage.act('designer', { kind: 'edit', label: 'tokens/color.json' }, 'warning contrast 4.5:1')
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/components/StatusBadge/StatusBadge.tsx' },
    4_000,
    7_000,
    'StatusBadge',
  )
  stage.act('designer', { kind: 'bash', label: 'npm run tokens:build' })
  await stage.work(
    'frontend',
    { kind: 'bash', label: 'npm run storybook -- --ci --smoke-test' },
    3_000,
    5_000,
  )
}

async function emptyState({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const withReviewer = rng.chance(0.5)
  const invite: AgentName[] = withReviewer ? ['frontend', 'reviewer'] : ['frontend']

  stage.act('frontend', { kind: 'edit', label: 'src/pages/orders/OrdersTable.tsx' })
  await stage.work(
    'designer',
    { kind: 'edit', label: 'src/components/EmptyState/EmptyState.tsx' },
    3_000,
    5_000,
    'empty states',
  )

  const q = await stage.ask(
    'designer',
    'frontend',
    phrase(
      [
        "The empty orders list shows a bare 'No data'. Which cases do you need covered: no orders at all, no results for a filter, or also an error?",
        "I'm designing EmptyState for the orders list. Do you tell 'customer never ordered' apart from 'filter matched nothing' in code today?",
        'When the orders query fails, what does the page show right now? I want the empty and error states to look related but not identical.',
      ],
      p,
    ),
  )
  await stage.work('frontend', { kind: 'read', label: 'src/pages/orders/OrdersTable.tsx' }, 1_500, 2_500)
  await stage.answer(
    'frontend',
    q,
    phrase(
      [
        "All three. Today they render the same 'No data' row, which is why support thinks orders vanish when a filter is active.",
        "Not yet, both say 'No data'. I can distinguish them: no filters plus zero results means never ordered. Errors are separate and currently only a red toast.",
        'A toast plus an empty table, which looks exactly like having no orders. Separate states would help a lot.',
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'designer',
      topic: 'EmptyState for orders',
      agenda: 'Presets, actions, accessibility',
      invite,
    },
    async (m) => {
      await m.say(
        'designer',
        'Proposal: one EmptyState with an illustration slot, a title, one sentence and an optional action. Three presets: first-time, filtered, error.',
      )
      await m.say(
        'frontend',
        "For filtered, the action should be 'Clear filters' and it must keep the search text. For error, 'Try again' re-runs the query without a page reload.",
      )
      await m.say(
        'designer',
        '[DECISION] EmptyState with presets first-time, filtered and error; actions Browse products, Clear filters, Try again. Illustrations only on first-time.',
      )
      if (withReviewer) {
        await m.say(
          'reviewer',
          'The error preset needs role=alert so screen readers announce it; the other two must not.\n[TODO] frontend: add axe checks for all three presets.',
        )
      }
      await m.share('designer', {
        name: 'empty-state.spec.md',
        mime: MARKDOWN_MIME,
        content: emptyStateSpec(),
        note: 'three presets',
        text: 'empty-state.spec.md v{v}: presets, copy, actions and behaviour.',
      })
      await m.say(
        'frontend',
        "[TODO] frontend: replace the 'No data' row in OrdersTable with EmptyState and wire Clear filters to keep the search text.",
      )
      return `EmptyState with three presets (first-time, filtered, error) and their actions; spec in empty-state.spec.md. frontend replaces the 'No data' row${withReviewer ? ' and adds axe checks' : ''}.`
    },
  )

  stage.act('designer', { kind: 'edit', label: 'src/components/EmptyState/EmptyState.stories.tsx' })
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/pages/orders/OrdersTable.tsx' },
    4_000,
    7_000,
    'EmptyState presets',
  )
  await stage.work('frontend', { kind: 'bash', label: 'npm run test -- --run OrdersTable' }, 3_000, 5_000)
}

async function priceTag({ stage, rng }: ScenarioContext, p: number): Promise<void> {
  const withReviewer = rng.chance(0.5)
  const invite: AgentName[] = withReviewer ? ['frontend', 'reviewer'] : ['frontend']

  stage.act('frontend', { kind: 'edit', label: 'src/lib/formatMoney.ts' })
  await stage.work(
    'designer',
    { kind: 'edit', label: 'src/components/PriceTag/PriceTag.stories.tsx' },
    3_000,
    5_000,
    'price tag',
  )

  const q = await stage.ask(
    'designer',
    'frontend',
    phrase(
      [
        'Now that totals arrive as Money, I am designing a PriceTag. Should the currency show as a symbol, a code, or both?',
        'PriceTag question: shoppers on the Swiss store see CHF and EUR prices. Do we print the ISO code, the symbol, or let Intl decide?',
        'Before I draw PriceTag I need the formatting rules: who decides how the currency is displayed, the store locale or the order itself?',
      ],
      p,
    ),
  )
  await stage.work('frontend', { kind: 'read', label: 'src/lib/formatMoney.ts' }, 1_500, 2_500)
  await stage.answer(
    'frontend',
    q,
    phrase(
      [
        "Let Intl.NumberFormat decide by locale, but always show the code when the order currency differs from the store's. Discounts also need a strikethrough price.",
        'Intl with the store locale. The ISO code only appears when the currency is not the store default, which is the CHF and EUR case. We need a discounted variant too.',
        'The Money value decides the number and the store locale decides the format; Intl handles both. Discounted items show old and new price side by side.',
      ],
      p,
    ),
  )
  await stage.wait(1_000, 2_000)

  await stage.meeting(
    {
      host: 'designer',
      topic: 'PriceTag component',
      agenda: 'Formatting, discounts, narrow layouts',
      invite,
    },
    async (m) => {
      await m.say(
        'designer',
        'Proposal: PriceTag takes a Money and an optional compareAt Money. Tabular numerals, currency formatted by Intl, compareAt struck through in the muted color.',
      )
      const q2 = await m.ask(
        'frontend',
        'What happens on narrow product cards when both prices do not fit on one line?',
      )
      await m.answer(
        'designer',
        q2,
        'compareAt wraps below the price, never the other way round, and below 160 px it is dropped entirely.',
      )
      await m.say(
        'designer',
        '[DECISION] PriceTag(money, compareAt?) formatted by Intl with the store locale; the ISO code shows when the currency differs from the store default.',
      )
      if (withReviewer) {
        await m.say(
          'reviewer',
          "A struck-through price has to be read as the old one.\n[TODO] frontend: add visually hidden 'was' and 'now' labels for screen readers.",
        )
      }
      await m.share('designer', {
        name: 'price-tag.spec.md',
        mime: MARKDOWN_MIME,
        content: priceTagSpec(),
        note: 'anatomy, layout, a11y',
        text: 'price-tag.spec.md v{v}: anatomy, wrapping rules and screen reader labels.',
      })
      await m.say(
        'frontend',
        '[TODO] frontend: build PriceTag on top of formatMoney and use it in OrderDetail and the cart.',
      )
      return `PriceTag(money, compareAt?) formatted by Intl with the store locale; ISO code when the currency differs; compareAt wraps below and drops under 160 px. Spec in price-tag.spec.md; frontend builds it.`
    },
  )

  stage.act('designer', { kind: 'think', label: 'subagent: contrast audit' })
  await stage.work(
    'frontend',
    { kind: 'edit', label: 'src/components/PriceTag/PriceTag.tsx' },
    4_000,
    7_000,
    'PriceTag',
  )
  await stage.work('frontend', { kind: 'bash', label: 'npm run test -- --run PriceTag' }, 3_000, 5_000)
}

const VARIANTS = [statusBadge, emptyState, priceTag] as const

export const componentScenario: Scenario = {
  id: 'component',
  title: 'Designer and frontend agree on a component',
  variants: VARIANTS.length,
  async run(ctx) {
    const { variant, cycle } = rotation(ctx.round, VARIANTS.length)
    await (VARIANTS[variant] ?? statusBadge)(ctx, cycle)
  },
}
