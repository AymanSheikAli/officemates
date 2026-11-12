/// <reference lib="dom" />
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { SHOTS, startUiHub, type UiHub, waitReady, watchConsole } from './hub'

// The fixture feed plays the scripted office story as real protocol frames, so these tests need no agents.
// The page is still served by a real hub, so its CSP applies to everything the UI does.

let hub: UiHub

test.beforeAll(async () => {
  hub = await startUiHub()
})

test.afterAll(async () => {
  await hub?.close()
})

const BEATS: [number, string][] = [
  [2.2, 'reviewer-walks-in'],
  [6.6, 'dm-envelope'],
  [15.6, 'walk-to-meeting'],
  [19.5, 'meeting-and-wake'],
  [24, 'approval-needed'],
  [27.6, 'approved'],
  [36.4, 'walk-back-thinking'],
  [47.2, 'reviewer-leaves'],
]

test('renders the fixture office without console errors or CSP violations', async ({ page }) => {
  const problems = watchConsole(page)
  await page.goto(`${hub.url}/?fixture=1&t=24&theme=day&paused=1`)
  await waitReady(page)
  await expect(page.locator('#stage')).toBeVisible()
  await expect(page.locator('.hud h1')).toHaveText('shop team')
  await expect(page.locator('.banner.demo')).toContainText('simulated agents')
  await expect(page.locator('.stats')).toContainText('5')
  await expect(page.getByRole('tab', { name: 'Feed' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.feed')).toContainText('Need total, currency, items[]')
  // accessible list of agents for screen readers
  await expect(page.locator('section[aria-label="Agents in the office"] li')).toHaveCount(5)
  await expect(page.locator('section[aria-label="Agents in the office"]')).toContainText(
    'db-migrator on frankfurt-api',
  )
  const ms = await page.evaluate(() => window.__officemates?.frameMs() ?? 99)
  expect(ms).toBeLessThan(40)
  expect(problems).toEqual([])
})

for (const theme of ['day', 'night'] as const) {
  test(`screenshots of the story beats (${theme})`, async ({ page }) => {
    const problems = watchConsole(page)
    for (const [t, name] of BEATS) {
      await page.goto(`${hub.url}/?fixture=1&t=${t}&theme=${theme}&paused=1&panel=0`)
      await waitReady(page)
      await page.waitForTimeout(450)
      await page.screenshot({ path: join(SHOTS, `beat-${String(t).padStart(4, '0')}-${name}-${theme}.png`) })
    }
    await page.goto(`${hub.url}/?fixture=1&t=24&theme=${theme}&paused=1`)
    await waitReady(page)
    await page.waitForTimeout(450)
    await page.screenshot({ path: join(SHOTS, `panel-feed-${theme}.png`) })
    expect(problems).toEqual([])
  })
}

test('approval card stands out, and Allow sends approval.decide and turns it green', async ({ page }) => {
  const problems = watchConsole(page)
  await page.goto(`${hub.url}/?fixture=1&t=22.4&theme=day&paused=1`)
  await waitReady(page)
  const card = page.locator('.card-layer .ocard')
  await expect(card).toBeVisible()
  await expect(card).toHaveAttribute('data-status', 'pending')
  await expect(card.locator('.ocard-title')).toHaveText(/approval needed/i)
  await expect(card.locator('.ocard-cmd')).toContainText('ALTER TABLE orders ADD COLUMN currency char(3)')
  await expect(card.locator('.ocard-name')).toHaveText('db-migrator')
  // Bold on purpose: amber band, thick dark border, and big enough to hit on a phone.
  const style = await card.evaluate((el) => {
    const band = el.querySelector('.ocard-band') as HTMLElement
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return {
      band: getComputedStyle(band).backgroundColor,
      border: Number.parseFloat(cs.borderTopWidth),
      w: r.width,
      h: r.height,
    }
  })
  expect(style.band).toBe('rgb(245, 165, 36)')
  expect(style.border).toBeGreaterThanOrEqual(2)
  expect(style.w).toBeGreaterThan(200)
  const allow = card.getByRole('button', { name: /^Allow/ })
  const box = await allow.boundingBox()
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(30)
  await page.screenshot({ path: join(SHOTS, 'approval-card-pending.png') })
  await allow.click()
  const sent = (await page.evaluate(() => window.__officemates?.sent() ?? [])) as {
    t: string
    decision?: string
    approvalId?: string
  }[]
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ t: 'approval.decide', decision: 'allow' })
  expect(sent[0]?.approvalId).toMatch(/^p_/)
  await expect(card).toHaveAttribute('data-status', 'allowed')
  await expect(card.locator('.ocard-title')).toHaveText(/approved/i)
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(SHOTS, 'approval-card-approved.png') })
  // the Approvals tab agrees
  await page.getByRole('tab', { name: 'Approvals' }).click()
  await expect(page.locator('.panel-body')).toContainText('Nothing needs approval right now')
  expect(problems).toEqual([])
})

test('panels: meeting view, machines with invite, approvals, audit, settings, inspector', async ({
  page,
}) => {
  const problems = watchConsole(page)
  await page.goto(`${hub.url}/?fixture=1&t=24&theme=day&paused=1`)
  await waitReady(page)
  // meeting view from the live meeting card
  await page.locator('.meet-card').first().click()
  await expect(page.locator('.mhead h2')).toHaveText('Orders API')
  await expect(page.locator('.members')).toContainText('backend')
  await page.getByLabel('Say something in Orders API').fill('Ship it when CI is green.')
  await page.getByRole('button', { name: 'Send to the meeting' }).click()
  await expect(page.locator('.panel-body .feed')).toContainText('Ship it when CI is green.')
  const said = (await page.evaluate(() => window.__officemates?.sent() ?? [])) as {
    t: string
    to?: { kind: string }
  }[]
  expect(said.some((f) => f.t === 'operator.say' && f.to?.kind === 'room')).toBe(true)
  await page.screenshot({ path: join(SHOTS, 'panel-meeting.png') })
  // machines + invite
  await page.getByRole('tab', { name: 'Machines' }).click()
  await expect(page.locator('.panel-body')).toContainText('studio-imac')
  await expect(page.locator('.panel-body .fp').first()).toHaveText(
    /^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/,
  )
  await page.getByRole('button', { name: 'Invite a machine' }).click()
  await expect(page.locator('.modal .cmd code')).toContainText('officemates join ')
  await page.waitForTimeout(450)
  await page.screenshot({ path: join(SHOTS, 'panel-invite.png') })
  await page.getByRole('button', { name: 'Done' }).click()
  await page.getByRole('button', { name: 'Approve' }).click()
  await expect(page.locator('.panel-body .item.warn')).toHaveCount(0)
  await page.screenshot({ path: join(SHOTS, 'panel-machines.png') })
  // approvals + audit + settings
  await page.getByRole('tab', { name: 'Approvals' }).click()
  await expect(page.locator('.panel-body')).toContainText('ALTER TABLE orders')
  await page.screenshot({ path: join(SHOTS, 'panel-approvals.png') })
  await page.getByRole('tab', { name: 'Audit' }).click()
  await expect(page.locator('.chain.ok')).toBeVisible()
  await page.getByRole('tab', { name: 'Settings' }).click()
  await expect(page.locator('.panel-body')).toContainText('Meeting brakes')
  await page.screenshot({ path: join(SHOTS, 'panel-settings.png') })
  // inspector: click a character on the canvas
  const at = await page.evaluate(() => window.__officemates?.agentAt('designer') ?? null)
  expect(at).not.toBeNull()
  await page.mouse.click(at?.x ?? 0, (at?.y ?? 0) + 6)
  await expect(page.locator('.inspector h2')).toHaveText('designer')
  await expect(page.locator('.inspector')).toContainText('macbook-pro')
  await page.screenshot({ path: join(SHOTS, 'inspector.png') })
  await page.keyboard.press('Escape')
  await expect(page.locator('.inspector')).toHaveCount(0)
  expect(problems).toEqual([])
})

test('mobile: the panel becomes a bottom sheet', async ({ browser }) => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  })
  const page = await ctx.newPage()
  const problems = watchConsole(page)
  await page.goto(`${hub.url}/?fixture=1&t=24&theme=day&paused=1`)
  await waitReady(page)
  const panel = page.locator('aside.panel')
  const peek = await panel.boundingBox()
  expect(peek?.y ?? 0).toBeGreaterThan(700)
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(SHOTS, 'mobile-peek.png') })
  await page.getByRole('tab', { name: 'Feed' }).click()
  await page.waitForTimeout(450)
  const half = await panel.boundingBox()
  expect(half?.height ?? 0).toBeGreaterThan(300)
  await page.screenshot({ path: join(SHOTS, 'mobile-sheet.png') })
  await ctx.close()
  expect(problems).toEqual([])
})
