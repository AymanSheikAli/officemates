// A busy office for layout checks: 8 machines, 30 agents, 5 meetings (one more than there are rooms), direct
// messages, three decisions at once (one long command, one that was cut), an agent waiting for input, a
// machine on an old version, an app connected over MCP rules, and a team chat that needs paging.

import type { AgentStatus, Meeting } from '../../../src/shared/protocol'
import { CROWD, CROWD_KINDS, CROWD_RESTORE, CROWD_VENDORS } from './cast'
import type { SimOffice } from './sim-office'

export function seedCrowd(o: SimOffice): void {
  o.now = 0
  const t0 = o.wall()
  CROWD.forEach((m, i) => {
    o.addMachine({
      name: m.name,
      hostname: `${m.name}.internal`,
      platform: m.platform,
      ageDays: 60 - i,
      ...(m.version ? { version: m.version } : {}),
    })
    m.agents.forEach((name, seat) => {
      o.addAgent({
        name,
        machine: m.name,
        seat,
        vendor: CROWD_VENDORS[(i + seat) % CROWD_VENDORS.length] ?? 'other',
        role: `${name} role`,
        mode: seat % 3 === 2 ? 'resident' : 'interactive',
        cwd: `/work/${name}`,
        project: 'platform',
        status: crowdStatus(name, i, seat, t0),
      })
    })
  })
  longHistory(o)
  o.now = 0
}

function crowdStatus(name: string, i: number, seat: number, t0: number): AgentStatus {
  const idle = (ago: number, note?: string): AgentStatus => ({
    state: 'idle',
    since: t0 - ago,
    ...(note ? { note } : {}),
  })
  if (name === 'i18n') return idle(5 * 60_000, 'nothing queued; waiting for copy from the copywriter agent')
  if (name === 'etl') return idle(5 * 60_000)
  if (name === 'motion') return idle(30_000)
  if (name === 'icons')
    return { state: 'waiting', activity: { kind: 'bash', label: 'rm -rf node_modules' }, since: t0 - 10_000 }
  const kind = CROWD_KINDS[(i * 3 + seat) % CROWD_KINDS.length] ?? 'edit'
  const label =
    i === 0 && seat === 1
      ? 'pnpm --filter @shop/checkout test -- --runInBand --coverage --reporter=verbose'
      : kind === 'think'
        ? 'thinking'
        : `src/${name}/index.ts`
  return { state: 'working', activity: { kind, label }, since: t0 - 30_000 }
}

const QUESTIONS = [
  'How far are you?',
  'Can you check the failing test in the payments suite?',
  'Please rebase on main and push again.',
  'What does the last deploy look like?',
  'Is anything blocking you right now?',
  'Take the next open issue when you are done.',
]

const REPLIES = [
  'Almost done. One test is left.',
  'Fixed in `payments/refund.test.ts`. The clock was not mocked, so it failed after midnight.',
  'Rebased and pushed. No conflicts.',
  'Healthy. p95 is 180 ms and there are no errors since 09:12.',
  'I wait for a review of #412.',
  '| check | result |\n|---|---|\n| lint | ok |\n| types | ok |\n| tests | 212 passed |',
]

/** Three days of short exchanges, enough for several pages. */
function longHistory(o: SimOffice): void {
  const names = CROWD.flatMap((m) => m.agents)
  for (let i = 150; i > 0; i--) {
    o.now = -i * 26 * 60
    const first = names[(i * 7) % names.length] as string
    const second = names[(i * 7 + 3) % names.length] as string
    const to = i % 4 === 0 ? [first, second] : [first]
    const m = o.fromOperator(
      to.map((n) => o.agentId(n)),
      QUESTIONS[i % QUESTIONS.length] as string,
    )
    for (const [j, name] of to.entries()) {
      o.now += 40 + j * 15
      o.reach(m, o.agentId(name), 'acked')
      o.toOperator(name, REPLIES[(i + j) % REPLIES.length] as string, { replyTo: m.id })
    }
  }
}

export function scheduleCrowd(o: SimOffice): void {
  const rooms: Meeting[] = []
  const meet = (t: number, host: string, topic: string, invite: string[]) =>
    o.at(t, () => {
      rooms.push(o.startMeeting(host, topic, '1. Status\n2. Next steps', invite))
    })
  meet(1, 'frontend', 'Checkout redesign: cart totals, currency and the empty states for EU shoppers', [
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
    o.at(t, () => o.inMeeting(who, rooms[room] as Meeting, text))
  say(12, 'frontend', 0, 'Can we ship the cart page today? Totals need currency.')
  say(12.4, 'reviewer', 1, 'Changelog is ready, two blockers left.')
  say(12.8, 'analyst', 2, 'p95 latency doubled at 09:12 UTC, looks like the cache.')
  say(13.2, 'trainer', 3, 'New eval set has 4k samples.')
  say(13.6, 'waf-tuner', 4, 'Blocking the scraper ASN now.')
  say(14.4, 'backend', 0, 'Yes. I will add total, currency and items[] to /orders v2 and bump the version.')
  say(15, 'dashboards', 2, 'Confirmed.')
  o.at(15.6, () => o.direct('storybook', 'flaky-test-hunter', 'ask', 'Which test is flaky?'))
  o.at(15.8, () => o.direct('cache-warmer', 'motion', 'chat', 'Cache warmed.'))
  o.at(16, () => o.direct('prototype', 'cdn-purger', 'ask', 'Purge /assets please'))

  const ask = (t: number, agent: string, summary: string, command: string, cut = false) =>
    o.at(t, () => {
      o.requestApproval({
        agent,
        tool: 'Bash',
        summary,
        fields: [{ name: 'command', value: command, cut }],
        reasons: ['Deletes or overwrites data'],
      })
      o.setStatus(agent, 'waiting', { kind: 'bash', label: command.split('\n')[0] ?? command })
    })
  ask(18, 'db-migrator', 'Restore the database from the replica', CROWD_RESTORE)
  ask(
    18.3,
    'cache-warmer',
    'Clean the data dir',
    'cd /srv/app && \\\n  rm -rf /var/lib/postgresql/data/*',
    true,
  )
  ask(18.6, 'flaky-test-hunter', 'Force-push main', 'git push --force origin main')
  o.at(19, () => {
    o.requestApproval({
      agent: 'prototype',
      tool: 'Bash',
      summary: 'Install a package',
      fields: [{ name: 'command', value: 'npm install sharp@0.34' }],
      reasons: ['Asked in its own window'],
      kind: 'terminal',
    })
    o.setStatus('prototype', 'waiting', { kind: 'bash', label: 'npm install sharp' })
  })
  for (let t = 5; t <= 40; t += 5) o.at(t, () => o.emit({ t: 'stats', stats: o.stats() }))
}
