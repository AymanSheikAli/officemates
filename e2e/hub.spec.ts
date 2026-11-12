/// <reference lib="dom" />
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { newApprovalId } from '../src/shared/ids'
import type { Meeting } from '../src/shared/protocol'
import { Device } from './devices'
import { SHOTS, startUiHub, type UiHub, waitReady, watchConsole } from './hub'

// Against a real hub: two machines pair with real keys, agents register and work, a meeting runs and an
// approval is decided from the office view. The decision must reach the asking machine.

let hub: UiHub
const devices: Device[] = []

test.beforeAll(async () => {
  hub = await startUiHub()
})

test.afterAll(async () => {
  for (const d of devices.splice(0)) await d.stop()
  await hub?.close()
})

test('real hub: fragment login, live office, meeting, and Allow reaches the device', async ({ page }) => {
  const problems = watchConsole(page)
  const laptop = await Device.online(hub, 'laptop', 'darwin')
  const server = await Device.online(hub, 'build-server', 'linux')
  devices.push(laptop, server)
  const alice = await laptop.agent('alice', { role: 'Frontend', cwd: '/work/web' })
  const bob = await laptop.agent('bob', { vendor: 'codex' })
  const carol = await server.agent('carol', { role: 'Release', mode: 'resident' })
  laptop.status(alice.agentId, { state: 'working', activity: { kind: 'edit', label: 'src/App.tsx' } })
  laptop.status(bob.agentId, { state: 'working', activity: { kind: 'bash', label: 'npm test' } })
  server.status(carol.agentId, { state: 'idle', note: 'waiting for green CI' })

  // The admin token arrives in the fragment and must leave the address bar at once.
  await page.goto(`${hub.url}/login#t=${encodeURIComponent(hub.adminToken)}`)
  await waitReady(page)
  expect(page.url()).toBe(`${hub.url}/`)
  await expect(page.locator('.conn')).toHaveAttribute('data-state', 'live')
  const agents = page.locator('section[aria-label="Agents in the office"] li')
  await expect(agents).toHaveCount(3)
  await expect(page.locator('section[aria-label="Agents in the office"]')).toContainText(
    'carol on build-server',
  )
  await expect(page.locator('section[aria-label="Agents in the office"]')).toContainText(
    'waiting for green CI',
  )

  // A meeting: members walk to the room; their talk shows in the feed.
  const started = await laptop.request<{ meeting: Meeting }>({
    t: 'meeting.start',
    by: alice.agentId,
    topic: 'Release plan',
    invite: [carol.agentId],
  })
  const roomId = started.meeting.meetingId
  await laptop.say(alice.agentId, { kind: 'room', roomId }, 'Can we ship the cart page today?')
  await expect(page.locator('.meet-card')).toContainText('Release plan')
  await expect(page.locator('.feed')).toContainText('Can we ship the cart page today?')

  // A DM flies as an envelope and lands in the feed.
  await server.say(
    carol.agentId,
    { kind: 'agent', agentId: bob.agentId },
    'Is the test suite green on main?',
    'ask',
  )
  await expect(page.locator('.feed')).toContainText('Is the test suite green on main?')

  // The approval card appears over carol, Allow sends the decision to her machine.
  const approvalId = newApprovalId()
  await server.request({
    t: 'approval.request',
    approval: {
      approvalId,
      agentId: carol.agentId,
      kind: 'blocking',
      tool: 'Bash',
      summary: 'Deploy to production',
      detail: 'kubectl rollout restart deploy/api',
      reasons: ['Production change'],
      expiresAt: Date.now() + 5 * 60_000,
    },
  })
  server.status(carol.agentId, { state: 'waiting', activity: { kind: 'bash', label: 'kubectl rollout' } })
  const card = page.locator('.card-layer .ocard')
  await expect(card).toBeVisible()
  await expect(card).toHaveAttribute('data-status', 'pending')
  await expect(card.locator('.ocard-cmd')).toHaveText('kubectl rollout restart deploy/api')
  await page.waitForTimeout(2500)
  await page.screenshot({ path: join(SHOTS, 'hub-live-approval.png') })
  const decision = server.waitFrame('approval.decision', (f) => f.approvalId === approvalId)
  const allow = card.getByRole('button', { name: /^Allow/ })
  await expect(allow).toBeEnabled()
  await allow.click()
  await expect(decision).resolves.toMatchObject({ approvalId, decision: 'allow' })
  await expect(card).toHaveAttribute('data-status', 'allowed')
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(SHOTS, 'hub-live-approved.png') })

  // The operator speaks in the meeting; the agents' machines receive it.
  await page.locator('.meet-card').first().click()
  await page.getByLabel('Say something in Release plan').fill('Ship it after CI.')
  await page.getByRole('button', { name: 'Send to the meeting' }).click()
  await expect(
    laptop.waitFrame('msg.deliver', (f) => f.envelope.text === 'Ship it after CI.'),
  ).resolves.toBeTruthy()

  // Going offline walks the agent out; the list says so.
  await server.stop()
  await expect(page.locator('section[aria-label="Agents in the office"]')).toContainText(
    'carol on build-server, offline',
  )
  expect(problems).toEqual([])
})

test('real hub: a big office grows a pod grid and gives each meeting its own room', async ({ page }) => {
  const problems = watchConsole(page)
  const names = [
    'studio-mac',
    'api-eu',
    'ci-runner',
    'design-ipad',
    'data-box',
    'edge-node',
    'qa-laptop',
    'ml-gpu',
    'docs-pi',
  ]
  const roles = [
    'frontend',
    'backend',
    'reviewer',
    'designer',
    'analyst',
    'ops',
    'tester',
    'trainer',
    'writer',
  ]
  const machines: Device[] = []
  const per: string[][] = []
  for (const [i, n] of names.entries()) {
    const d = await Device.online(hub, n, i % 2 ? 'linux' : 'darwin')
    machines.push(d)
    devices.push(d)
    const mine: string[] = []
    for (let k = 0; k < (i % 3) + 1; k++) {
      const a = await d.agent(`${roles[i]}${k ? `-${k + 1}` : ''}`, {
        vendor: k % 2 ? 'codex' : 'claude-code',
      })
      mine.push(a.agentId)
      d.status(a.agentId, {
        state: 'working',
        activity: { kind: k % 2 ? 'bash' : 'edit', label: k % 2 ? 'npm test' : `src/${n}.ts` },
      })
    }
    per.push(mine)
  }
  const agentOf = (m: number, k = 0): string => {
    const id = per[m]?.[k]
    if (!id) throw new Error(`no agent ${m}/${k}`)
    return id
  }
  const meet = (m: number, topic: string, invite: string[]) =>
    machines[m]?.request({ t: 'meeting.start', by: agentOf(m), topic, invite })
  await meet(0, 'Checkout redesign', [agentOf(3), agentOf(5, 1)])
  await meet(1, 'Incident 4411', [agentOf(6), agentOf(7), agentOf(8, 2)])
  await meet(2, 'Release 1.4', [agentOf(4, 1), agentOf(2, 2)])
  const total = per.reduce((n, list) => n + list.length, 0)
  await page.goto(`${hub.url}/login#t=${encodeURIComponent(hub.adminToken)}`)
  await waitReady(page)
  // (earlier tests in this file may have left their own agents in the hub)
  await expect
    .poll(() => page.locator('section[aria-label="Agents in the office"] li').count())
    .toBeGreaterThanOrEqual(total)
  const info = await page.evaluate(() => window.__officemates?.layout())
  expect(info?.pods.length).toBeGreaterThanOrEqual(names.length)
  expect(info?.rooms).toBeGreaterThanOrEqual(3)
  expect(info?.meetingsInRooms).toBeGreaterThanOrEqual(3)
  await page.waitForTimeout(9000)
  const ms = await page.evaluate(() => window.__officemates?.frameMs() ?? 0)
  console.log(`big office: ${info?.pods.length} pods, ${info?.rooms} rooms, ${ms.toFixed(2)} ms per frame`)
  expect(ms).toBeLessThan(40)
  await page.screenshot({ path: join(SHOTS, 'hub-big-office.png') })
  await page.getByRole('button', { name: 'Hide the side panel' }).click()
  await page.waitForTimeout(900)
  await page.screenshot({ path: join(SHOTS, 'hub-big-office-full.png') })
  expect(problems).toEqual([])
})

test('real hub: three approvals at once never cover each other; a multi-line command is shown whole', async ({
  page,
}) => {
  const problems = watchConsole(page)
  const box = await Device.online(hub, 'db-box', 'linux')
  devices.push(box)
  const names = ['db-migrator', 'cache-warmer', 'flaky-test-hunter']
  const agents = []
  for (const n of names) agents.push(await box.agent(n, { mode: 'resident' }))
  await page.goto(`${hub.url}/login#t=${encodeURIComponent(hub.adminToken)}`)
  await waitReady(page)
  const details = [
    'cd /srv/app && \\\n  rm -rf /var/lib/postgresql/data/*',
    'redis-cli -h cache.internal FLUSHALL',
    'git push --force origin main',
  ]
  for (const [i, a] of agents.entries()) {
    await box.request({
      t: 'approval.request',
      approval: {
        approvalId: newApprovalId(),
        agentId: a.agentId,
        kind: 'blocking',
        tool: 'Bash',
        summary: `step ${i + 1}`,
        detail: details[i] as string,
        reasons: ['Destructive command'],
        expiresAt: Date.now() + 5 * 60_000,
      },
    })
    box.status(a.agentId, { state: 'waiting', activity: { kind: 'bash', label: 'waiting' } })
  }
  const live = page.locator('.card-layer .ocard-pos:not(.ocard-leave) .ocard[data-status="pending"]')
  await expect.poll(async () => (await live.count()) > 0).toBe(true)
  await page.waitForTimeout(1200)
  const boxes = await live.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const p = boxes[i]
      const q = boxes[j]
      const meet =
        p.x < q.x + q.width - 1 &&
        q.x < p.x + p.width - 1 &&
        p.y < q.y + q.height - 1 &&
        q.y < p.y + p.height - 1
      expect(meet, 'two approval cards overlap').toBe(false)
    }
  // the two-line command shows both lines, on its own card or as the queue's current card
  const migr = page.locator('.card-layer .ocard-pos:not(.ocard-leave) .ocard', {
    has: page.locator('.ocard-name', { hasText: 'db-migrator' }),
  })
  if ((await migr.count()) === 0) {
    for (let i = 0; i < 3 && (await migr.count()) === 0; i++)
      await page.getByRole('button', { name: 'Next approval' }).click()
  }
  await expect(migr.locator('.ocard-cmd .ln')).toHaveCount(2)
  await expect(migr.locator('.ocard-cmd')).toContainText('rm -rf /var/lib/postgresql/data/*')
  await page.screenshot({ path: join(SHOTS, 'hub-three-approvals.png') })
  expect(problems).toEqual([])
})

test('real hub: an empty office says how to invite the first machine', async ({ page }) => {
  const fresh = await startUiHub()
  try {
    await page.goto(`${fresh.url}/login#t=${encodeURIComponent(fresh.adminToken)}`)
    await waitReady(page)
    const empty = page.locator('.empty-office')
    await expect(empty).toBeVisible()
    await expect(empty).toContainText('No machines yet')
    await expect(page.getByRole('tab', { name: 'Machines' }).locator('.lbl')).toBeVisible()
    await page.screenshot({ path: join(SHOTS, 'hub-empty-office.png') })
    await empty.getByRole('button', { name: 'Invite a machine' }).click()
    await expect(page.locator('.modal')).toBeVisible()
  } finally {
    await fresh.close()
  }
})

test('real hub: a wrong token shows the login screen with an error', async ({ page }) => {
  await page.goto(`${hub.url}/login#t=not-the-token`)
  await expect(page.locator('.login .err')).toContainText('not valid')
  expect(page.url()).toBe(`${hub.url}/`)
  await page.getByLabel('Admin token').fill(hub.adminToken)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await waitReady(page)
  await expect(page.locator('.conn')).toHaveAttribute('data-state', 'live')
})

test('real hub: the UI reconnects with backoff after the hub restarts', async ({ page }) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { startHub } = await import('../src/hub')
  const { silentLogger } = await import('../src/shared/log')
  const { ROOT } = await import('./hub')
  const dataDir = mkdtempSync(join(tmpdir(), 'om-e2e-restart-'))
  const webDir = join(ROOT, 'dist', 'web')
  let h = await startHub({ port: 0, host: '127.0.0.1', dataDir, webDir, logger: silentLogger })
  const port = h.port
  const token = h.adminToken ?? ''
  try {
    await page.goto(`${h.url}/login#t=${encodeURIComponent(token)}`)
    await waitReady(page)
    await expect(page.locator('.conn')).toHaveAttribute('data-state', 'live')
    await h.close()
    await expect(page.locator('.banner.conn-lost')).toBeVisible()
    await expect(page.locator('.conn')).toHaveAttribute('data-state', /reconnecting|offline/)
    h = await startHub({ port, host: '127.0.0.1', dataDir, webDir, logger: silentLogger })
    await expect(page.locator('.conn')).toHaveAttribute('data-state', 'live', { timeout: 20_000 })
    await expect(page.locator('.banner.conn-lost')).toHaveCount(0)
  } finally {
    await h.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
