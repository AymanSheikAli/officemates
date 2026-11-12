import type { ApiFeature } from './world'
import { toYaml, type YamlValue } from './yaml'

/** Artifacts the demo agents share. Everything here is real, parseable content, not lorem ipsum. */

export const OPENAPI_NAME = 'orders.openapi.yaml'
export const OPENAPI_MIME = 'application/yaml'

const ref = (name: string): YamlValue => ({ $ref: `#/components/schemas/${name}` })
const jsonBody = (schema: YamlValue): YamlValue => ({ 'application/json': { schema } })

function moneySchema(): YamlValue {
  return {
    type: 'object',
    description: 'An amount of money. amount is in minor units (cents for EUR, pence for GBP).',
    required: ['amount', 'currency'],
    properties: {
      amount: { type: 'integer', format: 'int64', example: 4990 },
      currency: { type: 'string', pattern: '^[A-Z]{3}$', description: 'ISO 4217 code', example: 'EUR' },
    },
  }
}

function orderItemSchema(money: boolean): YamlValue {
  const properties: Record<string, YamlValue> = {
    sku: { type: 'string', example: 'TEE-ORG-M-BLK' },
    name: { type: 'string', example: 'Organic tee, black, M' },
    quantity: { type: 'integer', minimum: 1, example: 2 },
  }
  const required = ['sku', 'name', 'quantity']
  if (money) {
    properties.unitPrice = ref('Money')
    properties.lineTotal = ref('Money')
    properties.unit_price_cents = {
      type: 'integer',
      deprecated: true,
      description: 'Use unitPrice. Removed in API v2.',
    }
    required.push('unitPrice', 'lineTotal')
  } else {
    properties.unit_price_cents = { type: 'integer', minimum: 0, example: 2495 }
    required.push('unit_price_cents')
  }
  return { type: 'object', required, properties }
}

function orderSchema(features: ReadonlySet<ApiFeature>): YamlValue {
  const money = features.has('money')
  const properties: Record<string, YamlValue> = {
    id: { type: 'string', example: 'ord_8F2kq0ZpX1aB' },
    number: {
      type: 'integer',
      description: 'Human-facing order number, increasing, gaps allowed',
      example: 100482,
    },
    status: ref('OrderStatus'),
    customerId: { type: 'string', example: 'cus_3Hq9aZ' },
    createdAt: { type: 'string', format: 'date-time' },
    items: { type: 'array', minItems: 1, items: ref('OrderItem') },
  }
  const required = ['id', 'number', 'status', 'customerId', 'createdAt', 'items']
  if (money) {
    properties.total = ref('Money')
    properties.total_cents = {
      type: 'integer',
      deprecated: true,
      description: 'Use total. Removed in API v2.',
    }
    required.push('total')
  } else {
    properties.total_cents = { type: 'integer', minimum: 0, example: 4990 }
    required.push('total_cents')
  }
  if (features.has('fulfillment')) {
    properties.fulfillment = ref('Fulfillment')
    required.push('fulfillment')
  }
  return { type: 'object', required, properties }
}

function fulfillmentSchema(): YamlValue {
  return {
    type: 'object',
    description: 'Always present. status is pending until the warehouse ships the order.',
    required: ['status'],
    properties: {
      status: { type: 'string', enum: ['pending', 'shipped', 'delivered', 'returned'] },
      carrier: { type: ['string', 'null'], example: 'DHL' },
      trackingNumber: { type: ['string', 'null'], example: '00340434161094042557' },
      trackingUrl: {
        type: ['string', 'null'],
        format: 'uri',
        description: 'Built server-side from config/carriers.yaml',
      },
      shippedAt: { type: ['string', 'null'], format: 'date-time' },
    },
  }
}

function listOrders(features: ReadonlySet<ApiFeature>): YamlValue {
  const parameters: YamlValue[] = [
    { name: 'status', in: 'query', required: false, schema: ref('OrderStatus') },
  ]
  let schema: YamlValue = { type: 'array', items: ref('Order') }
  if (features.has('pagination')) {
    parameters.push(
      {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      },
      {
        name: 'cursor',
        in: 'query',
        required: false,
        description: 'Opaque cursor from nextCursor of the previous page',
        schema: { type: 'string' },
      },
    )
    schema = ref('OrderPage')
  }
  return {
    operationId: 'listOrders',
    summary: "List the signed-in customer's orders, newest first",
    tags: ['orders'],
    parameters,
    responses: {
      '200': { description: 'Orders', content: jsonBody(schema) },
      '401': { $ref: '#/components/responses/Unauthorized' },
    },
  }
}

/**
 * The Orders API contract (OpenAPI 3.1). `features` are the changes agreed in demo meetings so far; the
 * baseline is what the shop had before (integer cents, no currency, no pagination, no tracking).
 */
export function ordersOpenApi(opts: { version: number; features: ReadonlySet<ApiFeature> }): string {
  const { features } = opts
  const schemas: Record<string, YamlValue> = {
    OrderStatus: {
      type: 'string',
      enum: ['pending', 'paid', 'shipped', 'cancelled', 'refunded', 'partially_refunded'],
    },
  }
  if (features.has('money')) schemas.Money = moneySchema()
  schemas.Order = orderSchema(features)
  schemas.OrderItem = orderItemSchema(features.has('money'))
  schemas.NewOrder = {
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['sku', 'quantity'],
          properties: { sku: { type: 'string' }, quantity: { type: 'integer', minimum: 1 } },
        },
      },
      couponCode: { type: 'string', maxLength: 32 },
    },
  }
  if (features.has('fulfillment')) schemas.Fulfillment = fulfillmentSchema()
  if (features.has('pagination')) {
    schemas.OrderPage = {
      type: 'object',
      required: ['data', 'nextCursor'],
      properties: {
        data: { type: 'array', items: ref('Order') },
        nextCursor: { type: ['string', 'null'], description: 'null on the last page' },
      },
    }
  }
  schemas.Error = {
    type: 'object',
    required: ['code', 'message'],
    properties: { code: { type: 'string', example: 'not_found' }, message: { type: 'string' } },
  }

  const doc: YamlValue = {
    openapi: '3.1.0',
    info: {
      title: 'Shop Orders API',
      version: `1.${opts.version + 3}.0`,
      description: 'Orders and line items for the web shop. Amounts are integers in minor units.',
    },
    servers: [
      { url: 'https://api.shop.example/v1', description: 'production' },
      { url: 'https://staging-api.shop.example/v1', description: 'staging' },
    ],
    security: [{ bearerAuth: [] }],
    tags: [{ name: 'orders' }],
    paths: {
      '/orders': {
        get: listOrders(features),
        post: {
          operationId: 'createOrder',
          tags: ['orders'],
          requestBody: { required: true, content: jsonBody(ref('NewOrder')) },
          responses: {
            '201': { description: 'Created', content: jsonBody(ref('Order')) },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '422': { description: 'Unknown SKU or invalid coupon', content: jsonBody(ref('Error')) },
          },
        },
      },
      '/orders/{id}': {
        get: {
          operationId: 'getOrder',
          tags: ['orders'],
          parameters: [{ $ref: '#/components/parameters/OrderId' }],
          responses: {
            '200': { description: 'The order', content: jsonBody(ref('Order')) },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '404': { $ref: '#/components/responses/NotFound' },
          },
        },
      },
      '/orders/{id}/cancel': {
        post: {
          operationId: 'cancelOrder',
          tags: ['orders'],
          parameters: [{ $ref: '#/components/parameters/OrderId' }],
          responses: {
            '200': { description: 'Cancelled', content: jsonBody(ref('Order')) },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { description: 'Already shipped', content: jsonBody(ref('Error')) },
          },
        },
      },
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      parameters: {
        OrderId: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', pattern: '^ord_[0-9A-Za-z]{12}$' },
        },
      },
      responses: {
        Unauthorized: { description: 'Missing or expired token', content: jsonBody(ref('Error')) },
        NotFound: { description: 'No such order for this customer', content: jsonBody(ref('Error')) },
      },
      schemas,
    },
  }
  return toYaml(doc)
}

// ---------- SQL ----------

export const SQL_MIME = 'application/sql'

export function partialIndexMigration(name: string): string {
  return `-- ${name}.sql
-- Partial index for the open-orders list. CREATE INDEX CONCURRENTLY cannot run in a transaction.
-- migrate:no-transaction

-- +migrate Up
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_open_created_idx
    ON orders (created_at DESC, id DESC)
    WHERE status = 'open';

-- +migrate Down
DROP INDEX CONCURRENTLY IF EXISTS orders_open_created_idx;
`
}

export function sequenceMigration(name: string, start: number): string {
  return `-- ${name}.sql
-- Order numbers from a sequence instead of max(number) + 1, which raced under concurrent inserts.

-- +migrate Up
CREATE SEQUENCE orders_number_seq START WITH ${start} OWNED BY orders.number;
ALTER TABLE orders ALTER COLUMN number SET DEFAULT nextval('orders_number_seq');

-- +migrate Down
ALTER TABLE orders ALTER COLUMN number DROP DEFAULT;
DROP SEQUENCE orders_number_seq;
`
}

export function currencyBackfill(batch: number): string {
  return `-- backfill_orders_currency.sql
-- Copies the currency of the succeeded payment onto orders that still carry the EUR default.
-- Run in batches; every changed row is logged to currency_backfill_audit so it can be reverted.

CREATE TABLE IF NOT EXISTS currency_backfill_audit (
    order_id     text PRIMARY KEY,
    old_currency char(3) NOT NULL,
    new_currency char(3) NOT NULL,
    changed_at   timestamptz NOT NULL DEFAULT now()
);

-- One batch. The runner repeats it until it reports 0 rows, sleeping 200 ms in between.
WITH batch AS (
    SELECT o.id, o.currency AS old_currency, p.currency AS new_currency
    FROM orders o
    JOIN payments p ON p.order_id = o.id AND p.status = 'succeeded'
    WHERE o.currency <> p.currency
    ORDER BY o.id
    LIMIT ${batch}
    FOR UPDATE OF o SKIP LOCKED
), logged AS (
    INSERT INTO currency_backfill_audit (order_id, old_currency, new_currency)
    SELECT id, old_currency, new_currency FROM batch
    ON CONFLICT (order_id) DO NOTHING
)
UPDATE orders o
SET currency = b.new_currency
FROM batch b
WHERE o.id = b.id;
`
}

export function dropColumnMigration(name: string): string {
  return `-- ${name}.sql
-- total_cents was deprecated in API v1.5 and has had no readers since the finance export moved to
-- total_amount. Dropping a column only updates the catalog; no table rewrite.

-- +migrate Up
ALTER TABLE orders DROP COLUMN IF EXISTS total_cents;

-- +migrate Down
ALTER TABLE orders ADD COLUMN total_cents integer;
UPDATE orders SET total_cents = total_amount;
`
}

// ---------- diffs ----------

export const DIFF_MIME = 'text/x-diff'

/**
 * One unified-diff hunk. `body` lines start with ' ', '-' or '+'; an empty line is a blank context line
 * (editors strip the trailing space a literal one would need). The line counts are computed.
 */
export function hunk(oldStart: number, newStart: number, section: string, body: string): string {
  const lines = body
    .replace(/^\n/, '')
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => (l === '' ? ' ' : l))
  let oldCount = 0
  let newCount = 0
  for (const l of lines) {
    const mark = l[0]
    if (mark === ' ') {
      oldCount++
      newCount++
    } else if (mark === '-') oldCount++
    else if (mark === '+') newCount++
    else throw new Error(`invalid diff line: ${l}`)
  }
  const head = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${section ? ` ${section}` : ''}`
  return [head, ...lines].join('\n')
}

export function fileDiff(path: string, oldIndex: string, newIndex: string, hunks: readonly string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `index ${oldIndex}..${newIndex} 100644`,
    `--- a/${path}`,
    `+++ b/${path}`,
    ...hunks,
  ].join('\n')
}

const diffOf = (files: readonly string[]): string => `${files.join('\n')}\n`

export function doubleCouponDiff(sha: string): string {
  return diffOf([
    fileDiff('src/checkout/useCart.ts', sha, '4be81c2', [
      hunk(
        18,
        18,
        'export function useCart(cartId: string) {',
        `
   const { data: quote } = useQuery(['cart-quote', cartId], () => api.quoteCart(cartId))
   const items = quote?.items ?? []

-  const subtotal = useMemo(() => sumLines(items), [items])
-  const [total, setTotal] = useState(subtotal)
-
-  useEffect(() => {
-    // Re-applies the coupon whenever items change, on top of an already discounted total.
-    if (quote?.coupon) setTotal(applyCoupon(total, quote.coupon))
-  }, [items, quote?.coupon])
+  // The API applies discounts; the cart only shows what the quote says.
+  const subtotal = quote?.subtotal ?? zeroMoney
+  const total = quote?.total ?? subtotal

   return { items, subtotal, total, coupon: quote?.coupon }
 }
`,
      ),
    ]),
    fileDiff('src/checkout/useCart.test.ts', '0d9a3f1', 'c41e7b0', [
      hunk(
        40,
        40,
        "describe('useCart', () => {",
        `
     expect(result.current.total).toEqual(money(9000, 'EUR'))
   })
 })
+
+describe('coupons', () => {
+  it('does not apply a coupon twice when items change', async () => {
+    const { result, rerender } = renderCart({ subtotal: 10000, coupon: 'TEN', total: 9000 })
+    rerender({ items: [...fixtureItems, extraSock] })
+    await waitFor(() => expect(result.current.total).toEqual(money(9000, 'EUR')))
+  })
+
+  it('shows the total from the quote, not a client-side calculation', () => {
+    const { result } = renderCart({ subtotal: 10000, coupon: 'TEN', total: 9000 })
+    expect(result.current.total.amount).toBe(9000)
+  })
+})
`,
      ),
    ]),
  ])
}

export function timezoneDiff(sha: string): string {
  return diffOf([
    fileDiff('src/lib/formatDate.ts', sha, '9e04d7a', [
      hunk(
        1,
        1,
        '',
        `
-export function formatDate(iso: string, locale: string): string {
-  return new Intl.DateTimeFormat(locale, {
+export function formatDate(iso: string, locale: string, timeZone: string): string {
+  const showZone = timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone
+  return new Intl.DateTimeFormat(locale, {
     day: 'numeric',
     month: 'short',
     hour: '2-digit',
     minute: '2-digit',
+    timeZone,
+    // Customers abroad were confused by silent conversions: name the zone when it differs.
+    ...(showZone ? { timeZoneName: 'short' } : {}),
   }).format(new Date(iso))
 }
+
+export const accountTimeZone = (account: { timeZone?: string }): string =>
+  account.timeZone ?? 'Europe/Berlin'
`,
      ),
    ]),
    fileDiff('src/pages/orders/OrderHistory.tsx', '2f6c0aa', 'b81d3e5', [
      hunk(
        27,
        27,
        'export function OrderHistory({ account }: Props) {',
        `
       {orders.map((order) => (
         <Row key={order.id}>
           <Cell>#{order.number}</Cell>
-          <Cell>{formatDate(order.createdAt, locale)}</Cell>
+          <Cell>{formatDate(order.createdAt, locale, accountTimeZone(account))}</Cell>
           <Cell>
             <StatusBadge status={order.status} size="sm" />
           </Cell>
`,
      ),
    ]),
  ])
}

// ---------- component specs ----------

export const MARKDOWN_MIME = 'text/markdown'

export function statusBadgeSpec(contrast: string): string {
  return `# StatusBadge

Shows the status of an order. One component for the orders table, the order page and emails.

## States

| status | label (en) | token | icon (md only) |
| --- | --- | --- | --- |
| pending | Pending | status.neutral | clock |
| paid | Paid | status.info | credit-card |
| shipped | Shipped | status.success | truck |
| cancelled | Cancelled | status.danger | x-circle |
| refunded | Refunded | status.warning | rotate-ccw |
| partially_refunded | Partially refunded | status.warning | rotate-ccw |

## Sizes

- \`md\`: 24 px tall, 12 px horizontal padding, icon 16 px + 4 px gap.
- \`sm\`: 20 px tall, 8 px horizontal padding, no icon. Used in table rows (36 px).

## Rules

- Labels never truncate. In tables the status column grows instead.
- Color is never the only signal: the label is always visible.
- Text contrast is at least 4.5:1 on the badge background in light and dark themes
  (warning was ${contrast}:1 before this change; status.warning.fg darkened).
- In tables the badge is plain text. Use \`role="status"\` only where it updates live.

## Props

\`\`\`ts
type StatusBadgeProps = {
  status: OrderStatus
  size?: 'md' | 'sm' // default 'md'
}
\`\`\`
`
}

export function emptyStateSpec(): string {
  return `# EmptyState

One component for lists with nothing to show. Replaces the bare "No data" rows.

## Presets

| preset | title | body | action |
| --- | --- | --- | --- |
| first-time | No orders yet | Your orders will show up here after checkout. | Browse products |
| filtered | No orders match these filters | Try a different status or date range. | Clear filters |
| error | Orders could not be loaded | Check your connection and try again. | Try again |

## Behaviour

- Clear filters keeps the search text and resets status and date range only.
- Try again re-runs the query in place; no page reload.
- Illustration slot is used by first-time only (160 px, decorative, \`alt=""\`).
- The error preset uses \`role="alert"\`; the other presets are plain content.

## Props

\`\`\`ts
type EmptyStateProps = {
  preset: 'first-time' | 'filtered' | 'error'
  onAction?: () => void
}
\`\`\`
`
}

export function priceTagSpec(): string {
  return `# PriceTag

Displays a Money value from the API. Formatting is done by Intl.NumberFormat with the store locale.

## Anatomy

- price: tabular numerals, font weight 600.
- compareAt (optional): the old price, struck through, color text.muted.
- ISO code: shown after the price only when the currency differs from the store default (CHF on the EUR store).

## Layout

- compareAt sits to the right of the price; on narrow cards it wraps below it, never above.
- Under 160 px of width compareAt is dropped.

## Accessibility

- Screen readers hear "was 59,90 €, now 49,90 €": visually hidden "was" and "now" labels.
- The struck-through price is not announced as deleted text.

## Props

\`\`\`ts
type PriceTagProps = {
  money: Money
  compareAt?: Money
  size?: 'md' | 'lg'
}
\`\`\`
`
}
