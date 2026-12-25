// The office story: five agents on three machines work, ask each other, meet, need a decision, and one of
// them comes and goes. It repeats every LOOP seconds with another subject.

import type { Approval, Meeting, UiMessage } from '../../../src/shared/protocol'
import {
  AGENTS,
  CHANGELOG_MD,
  MACHINES,
  ORDERS_YAML,
  TOKENS_CSS,
  TOOLS,
  VARIANTS,
  type Variant,
} from './cast'
import type { SimOffice } from './sim-office'

/** Seconds per story loop. */
export const LOOP = 56

const MIN = 60

export function seedStory(o: SimOffice): void {
  o.now = 0
  for (const m of MACHINES) o.addMachine(m)
  const t0 = o.wall()
  for (const a of AGENTS) {
    const first = (TOOLS[a.name] ?? [])[0]
    o.addAgent({
      ...a,
      status:
        a.name === 'reviewer'
          ? { state: 'offline', since: t0 - 20 * MIN * 1000 }
          : a.name === 'db-migrator' || !first
            ? { state: 'idle', since: t0 - 5 * MIN * 1000 }
            : { state: 'working', activity: first, since: t0 - 30_000 },
    })
  }
  pastConversation(o)
  o.now = 0
}

/** What was said before the page opened. */
function pastConversation(o: SimOffice): void {
  const at = (minutes: number, run: () => void) => {
    o.now = -minutes * MIN
    run()
  }
  const ids = (...names: string[]) => names.map((n) => o.agentId(n))
  const tell = (names: string[], text: string): UiMessage => {
    const m = o.fromOperator(ids(...names), text)
    for (const id of ids(...names)) o.reach(m, id, 'acked')
    return m
  }
  let q = {} as UiMessage

  at(47, () => {
    q = tell(
      ['frontend', 'designer', 'backend', 'reviewer'],
      'Morning. What are you all on today? One line each please.',
    )
  })
  at(46.6, () =>
    o.toOperator('frontend', 'The cart page. It still shows totals without a currency.', { replyTo: q.id }),
  )
  at(46.5, () =>
    o.toOperator('designer', 'Radius scale v3, then the empty states for the cart.', { replyTo: q.id }),
  )
  at(46.3, () => o.toOperator('backend', '`/orders` v2 with totals and currency.', { replyTo: q.id }))
  at(46.1, () => o.toOperator('reviewer', 'Release notes for 1.4, and two pull requests.', { replyTo: q.id }))

  at(31, () => {
    q = tell(['backend', 'frontend'], '@backend please send @frontend the field names before you build them')
  })
  at(30.4, () =>
    o.toOperator(
      'backend',
      'Sent. The new fields are:\n\n- `total` in minor units\n- `currency` as a three letter code\n- `items[]` with `sku` and `qty`',
      { replyTo: q.id },
    ),
  )
  at(30.1, () =>
    o.toOperator('frontend', 'Got them. I build the page against a mock until the API is up.', {
      replyTo: q.id,
    }),
  )

  let standup = {} as Meeting
  at(15, () => {
    standup = o.startMeeting('frontend', 'Morning standup', 'Status round', ['designer'])
  })
  at(14.7, () => o.inMeeting('frontend', standup, 'Cart page today, then the checkout copy.'))
  at(14.4, () => o.inMeeting('designer', standup, 'Tokens v3 first, then the empty states.'))
  at(14, () =>
    o.endMeeting(standup, 'ended', '[STATUS] frontend: cart page. designer: tokens v3, empty states.'),
  )

  let old = {} as Approval
  at(12, () => {
    old = o.requestApproval({
      agent: 'reviewer',
      tool: 'Bash',
      summary: 'Publish a dry-run build',
      fields: [{ name: 'command', value: 'npm publish --dry-run' }],
      reasons: ['Uses the network'],
    })
  })
  at(11.8, () => o.settle(old, 'allowed', 'allowed by operator'))

  at(9.5, () => {
    q = tell(['designer'], 'Can the cart and the checkout use the same corner radius?')
  })
  at(9.1, () =>
    o.share('designer', {
      name: 'tokens.css',
      mime: 'text/css',
      content: TOKENS_CSS,
      version: 3,
      note: 'Radius scale v3',
    }),
  )
  at(9, () => {
    o.direct('designer', 'frontend', 'chat', 'Pushed the new radius scale to tokens.css (v3).')
    o.toOperator(
      'designer',
      'They do now. Both use `--radius-md`:\n\n```css\n--radius-sm: 6px;\n--radius-md: 10px;\n--radius-lg: 16px;\n```\n\nThe file is **tokens.css**, version 3.',
      { replyTo: q.id },
    )
  })
  at(8.5, () => o.direct('frontend', 'designer', 'chat', 'Looks good. I use it in the cart page now.'))

  at(1.4, () =>
    o.toOperator(
      'backend',
      'Orders from before March have no currency. Should I fill in EUR, or leave them empty?',
      { type: 'ask' },
    ),
  )
}

/** Desk work, one activity after the other. */
function desk(o: SimOffice, name: string, from: number, to: number, every: number, offset = 0): void {
  const list = TOOLS[name] ?? []
  let i = offset
  for (let t = from; t < to - 0.4; t += every) {
    const activity = list[i++ % list.length]
    if (activity) o.at(t, () => o.setStatus(name, 'working', activity))
  }
}

/** Queues round `k` of the story. */
export function scheduleStory(o: SimOffice, k: number): void {
  const T = (t: number) => k * LOOP + t
  const v = VARIANTS[k % VARIANTS.length] as Variant
  if (k === 0) newComputer(o)
  morning(o, k, v, T)
  meeting(o, k, v, T)
  migration(o, k, v, T)
  terminalPrompt(o, k, T)
  for (let t = 5; t <= LOOP; t += 5) o.at(T(t), () => o.emit({ t: 'stats', stats: o.stats() }))
}

/** A computer that joined and waits for the person to approve it. */
function newComputer(o: SimOffice): void {
  o.at(4, () =>
    o.addMachine(
      { name: 'studio-imac', hostname: 'studio-imac.local', platform: 'darwin', ageDays: 0 },
      'pending',
    ),
  )
}

type At = (t: number) => number

/** Everybody at their desks; the reviewer walks in, and frontend asks backend something. */
function morning(o: SimOffice, k: number, v: Variant, T: At): void {
  o.at(T(1.2), () => o.setOnline('reviewer', true))
  o.at(T(2), () => o.setStatus('reviewer', 'working', TOOLS.reviewer?.[0]))
  desk(o, 'reviewer', T(5.5), T(13), 3.3, 1)

  let question: UiMessage | undefined
  desk(o, 'frontend', T(0.3), T(5.2), 2.6, k)
  o.at(T(5.2), () => o.setStatus('frontend', 'working', { kind: 'message', label: 'asking backend' }))
  o.at(T(5.6), () => {
    question = o.direct('frontend', 'backend', 'ask', v.ask)
  })
  desk(o, 'frontend', T(6.6), T(13), 2.9, k + 2)

  desk(o, 'backend', T(0.2), T(6), 3.1, k)
  o.at(T(6.2), () => o.setStatus('backend', 'working', { kind: 'message', label: 'reading a message' }))
  o.at(T(7.4), () => o.setStatus('backend', 'working', { kind: 'think', label: 'thinking' }))
  o.at(T(9.3), () => {
    o.setStatus('backend', 'working', { kind: 'message', label: 'answering frontend' })
    o.direct('backend', 'frontend', 'answer', v.answer, question)
  })
  desk(o, 'backend', T(10.2), T(13), 1.4, k + 4)
  desk(o, 'designer', T(0.4), T(35), 3.7, k)
}

/** Backend calls a meeting, a file is shared, and the person gets the result. */
function meeting(o: SimOffice, k: number, v: Variant, T: At): void {
  let m = {} as Meeting
  o.at(T(13), () => {
    m = o.startMeeting('backend', v.topic, v.agenda, ['frontend', 'reviewer'])
    for (const name of ['backend', 'frontend', 'reviewer'])
      o.setStatus(name, 'working', { kind: 'message', label: `in the meeting ${v.topic}` })
  })
  // Everyone is seated by about 23 s (a calm walk across the floor); the talk starts then.
  o.at(T(23.8), () => o.inMeeting('frontend', m, v.lines[0]))
  o.at(T(26.4), () => o.inMeeting('backend', m, v.lines[1]))
  o.at(T(27), () => {
    const file =
      k % 3 === 2
        ? { name: 'CHANGELOG.md', mime: 'text/markdown', content: CHANGELOG_MD }
        : {
            name: 'orders.openapi.yaml',
            mime: 'application/yaml',
            content: ORDERS_YAML,
            version: 2,
            note: 'cursor pagination, currency',
          }
    const meta = o.share('backend', file, m.meetingId)
    o.inMeeting('backend', m, `Shared ${meta.name} v${meta.version}`, o.fileMessage(meta))
  })
  o.at(T(29.4), () => o.inMeeting('reviewer', m, v.lines[2]))
  o.at(T(32), () => o.inMeeting('backend', m, v.lines[3]))
  o.at(T(34.2), () => o.endMeeting(m, 'ended', v.summary))
  o.at(T(36.2), () => {
    const meta = o.file(k % 3 === 2 ? 'CHANGELOG.md' : 'orders.openapi.yaml')?.artifact
    o.toOperator('backend', v.report, meta ? o.fileMessage(meta) : {})
  })
  desk(o, 'backend', T(36.5), T(LOOP), 3.4, k + 1)
  desk(o, 'frontend', T(36.5), T(LOOP), 3.6, k + 3)
  desk(o, 'reviewer', T(36), T(45.6), 3.5, k + 3)
  // The reviewer leaves, and is gone before the next round brings it back.
  o.at(T(45.6), () => o.setOnline('reviewer', false))
}

/** The database agent wakes up, needs a decision, and goes idle again. */
function migration(o: SimOffice, k: number, v: Variant, T: At): void {
  let approval: Approval | undefined
  o.at(T(19), () => o.setStatus('db-migrator', 'working', TOOLS['db-migrator']?.[0]))
  o.at(T(20.3), () => o.setStatus('db-migrator', 'working', TOOLS['db-migrator']?.[1]))
  o.at(T(21.2), () => {
    const cause = o.messages.findLast(
      (m) => m.from.kind === 'agent' && m.from.agentId === o.agentId('backend') && m.text === v.answer,
    )
    approval = o.requestApproval({
      agent: 'db-migrator',
      tool: 'Bash',
      summary: 'Apply migration 0042 to the orders table',
      fields: [
        {
          name: 'command',
          value: 'psql "$DATABASE_URL" -c "ALTER TABLE orders ADD COLUMN currency char(3)"',
        },
        { name: 'description', value: 'Apply migration 0042 to the orders table' },
      ],
      reasons: ['Changes the structure of a database'],
      triggeredBy: cause,
    })
    o.setStatus('db-migrator', 'waiting', { kind: 'bash', label: 'migrate up' })
  })
  // Nobody clicked: the story goes on as if the person had allowed it.
  o.at(T(27.2), () => {
    if (approval && o.settle(approval, 'allowed', 'allowed by operator'))
      afterDecision(o, 'db-migrator', true)
  })
  o.at(T(38), () => o.setStatus('db-migrator', 'idle', undefined, `applied migration 00${42 + k}`))
}

export function afterDecision(o: SimOffice, name: string, allowed: boolean): void {
  if (allowed) o.setStatus(name, 'working', { kind: 'bash', label: 'migrate up' })
  else o.setStatus(name, 'idle', undefined, 'you said no to the last step')
}

/** A question in the designer's own terminal: the office shows it, the answer is given over there. */
function terminalPrompt(o: SimOffice, k: number, T: At): void {
  o.at(T(35), () => o.setStatus('designer', 'working', { kind: 'think', label: 'thinking' }))
  desk(o, 'designer', T(36.6), T(39), 3.9, k + 2)
  let prompt: Approval | undefined
  o.at(T(39), () => {
    prompt = o.requestApproval({
      agent: 'designer',
      tool: 'Bash',
      summary: 'Install a package',
      fields: [{ name: 'command', value: 'npm install sharp@0.34' }],
      reasons: ['Asked in its own window'],
      kind: 'terminal',
    })
    o.setStatus('designer', 'waiting', { kind: 'bash', label: 'npm install sharp' })
  })
  o.at(T(42.6), () => {
    if (prompt) o.settle(prompt, 'cancelled', 'answered in terminal')
    o.setStatus('designer', 'working', { kind: 'bash', label: 'npm install sharp' })
  })
  desk(o, 'designer', T(44.2), T(LOOP), 3.9, k + 3)
}
