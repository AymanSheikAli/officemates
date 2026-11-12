import type { Activity, Vendor } from '../shared/protocol'

/** The demo office: three machines, five agents. Names follow SPEC 10. */

export type MachineName = 'macbook-pro' | 'frankfurt-api' | 'ci-runner'
export type AgentName = 'frontend' | 'designer' | 'backend' | 'db-migrator' | 'reviewer'

export interface MachineSpec {
  name: MachineName
  hostname: string
  platform: string
}

export interface AgentSpec {
  name: AgentName
  machine: MachineName
  role: string
  vendor: Vendor
  mode: 'interactive' | 'resident'
  cwd: string
  project: string
  model: string
}

export const MACHINES: readonly MachineSpec[] = [
  { name: 'macbook-pro', hostname: 'Mayas-MacBook-Pro.local', platform: 'darwin' },
  { name: 'frankfurt-api', hostname: 'api-fra1-02', platform: 'linux' },
  { name: 'ci-runner', hostname: 'ci-runner-07', platform: 'linux' },
]

export const AGENTS: readonly AgentSpec[] = [
  {
    name: 'frontend',
    machine: 'macbook-pro',
    role: 'Owns the web shop (React): checkout, order pages, account area',
    vendor: 'claude-code',
    mode: 'interactive',
    cwd: '/Users/maya/code/shop-web',
    project: 'shop-web',
    model: 'sonnet',
  },
  {
    name: 'designer',
    machine: 'macbook-pro',
    role: 'Design system: tokens, components, Storybook',
    vendor: 'claude-code',
    mode: 'interactive',
    cwd: '/Users/maya/code/shop-ui',
    project: 'shop-ui',
    model: 'sonnet',
  },
  {
    name: 'backend',
    machine: 'frankfurt-api',
    role: 'Owns the Orders API (Go) and its OpenAPI contract',
    vendor: 'claude-code',
    mode: 'interactive',
    cwd: '/srv/shop-api',
    project: 'shop-api',
    model: 'opus',
  },
  {
    name: 'db-migrator',
    machine: 'frankfurt-api',
    role: 'Writes and runs Postgres migrations for staging and production',
    vendor: 'claude-code',
    mode: 'resident',
    cwd: '/srv/shop-api/migrations',
    project: 'shop-api',
    model: 'sonnet',
  },
  {
    name: 'reviewer',
    machine: 'ci-runner',
    role: 'Reviews pull requests and keeps CI green',
    vendor: 'codex',
    mode: 'resident',
    cwd: '/home/ci/work/shop',
    project: 'shop',
    model: 'gpt-5-codex',
  },
]

/** Everyday work each agent drifts between when no scenario needs it. */
export const AMBIENT: Readonly<Record<AgentName, readonly Activity[]>> = {
  frontend: [
    { kind: 'edit', label: 'src/pages/account/AddressBook.tsx' },
    { kind: 'bash', label: 'npm run test -- --run src/pages/account' },
    { kind: 'read', label: 'src/api/client.ts' },
    { kind: 'search', label: 'useQuery\\(\\[.orders' },
    { kind: 'bash', label: 'npx tsc --noEmit -p tsconfig.app.json' },
    { kind: 'edit', label: 'src/checkout/ShippingStep.tsx' },
    { kind: 'web', label: 'developer.mozilla.org Intl.NumberFormat' },
    { kind: 'bash', label: 'npm run lint -- --fix src/checkout' },
  ],
  designer: [
    { kind: 'edit', label: 'tokens/color.json' },
    { kind: 'bash', label: 'npm run tokens:build' },
    { kind: 'edit', label: 'src/components/Button/Button.stories.tsx' },
    { kind: 'read', label: 'docs/foundations/spacing.mdx' },
    { kind: 'bash', label: 'npm run storybook -- --ci --smoke-test' },
    { kind: 'think', label: 'subagent: contrast audit' },
    { kind: 'edit', label: 'src/components/Toast/Toast.tsx' },
  ],
  backend: [
    { kind: 'edit', label: 'internal/orders/handler.go' },
    { kind: 'bash', label: 'go test ./internal/orders/... -count=1' },
    { kind: 'read', label: 'internal/payments/client.go' },
    { kind: 'bash', label: 'golangci-lint run ./internal/...' },
    { kind: 'search', label: 'func (s \\*Store) ListOrders' },
    { kind: 'edit', label: 'internal/orders/repo.go' },
    { kind: 'bash', label: 'make openapi-lint' },
  ],
  'db-migrator': [
    { kind: 'bash', label: 'psql "$STAGING_DATABASE_URL" -c "\\d orders"' },
    { kind: 'read', label: 'migrations/0041_orders_customer_idx.sql' },
    { kind: 'bash', label: 'migrate -path . -database "$STAGING_DATABASE_URL" version' },
    { kind: 'bash', label: "psql -c 'select now() - pg_last_xact_replay_timestamp()'" },
    { kind: 'search', label: 'ALTER TABLE orders' },
  ],
  reviewer: [
    { kind: 'bash', label: 'gh pr list --search "review-requested:@me"' },
    { kind: 'bash', label: 'gh pr diff 477' },
    { kind: 'read', label: 'src/checkout/PaymentStep.tsx' },
    { kind: 'tool', label: 'github.create_review_comment' },
    { kind: 'bash', label: 'gh run list --branch main --limit 5' },
    { kind: 'search', label: 'TODO\\(release\\)' },
  ],
}
