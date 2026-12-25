/// <reference lib="dom" />
import { expect, type Page, test } from '@playwright/test'
import { expectSmooth, openDemo, startUiHub, type UiHub, watchConsole } from './hub'

// A busy office: 8 computers, 30 agents, 5 meetings, days of messages, and three decisions at once. One of
// them is a long script, and one was cut on its way.

let hub: UiHub

test.beforeAll(async () => {
  hub = await startUiHub()
})
test.afterAll(async () => {
  await hub?.close()
})

/** Where every name in the office is written: its box on the canvas in CSS pixels. */
async function recordNames(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __names: { s: string; x: number; y: number; w: number; a: number }[] }
    w.__names = []
    const draw = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (s: string, x: number, y: number, max?: number) {
      if (this.font.startsWith('650')) {
        const m = this.getTransform()
        const d = devicePixelRatio
        w.__names.push({
          s,
          x: (m.a * x + m.e) / d,
          y: (m.d * y + m.f) / d,
          w: (m.a * this.measureText(s).width) / d,
          a: this.globalAlpha,
        })
      }
      return max === undefined ? draw.call(this, s, x, y) : draw.call(this, s, x, y, max)
    }
  })
}

/** The names of one frame, without those that are fading in or out. */
const names = (page: Page, t: number): Promise<{ s: string; x: number; y: number; w: number }[]> =>
  page.evaluate((to) => {
    const w = window as unknown as { __names: { s: string; x: number; y: number; w: number; a: number }[] }
    w.__names = []
    window.__officemates?.setTime(to)
    return w.__names.filter((n) => n.a > 0.99)
  }, t)

test('names in the office never cover each other, from far and from near', async ({ page }) => {
  const problems = watchConsole(page)
  await recordNames(page)
  await openDemo(page, hub, { scenario: 'crowd', t: 20 })
  const zoom = page.getByRole('button', { name: 'Zoom in' })
  const counts: number[] = []
  for (let step = 0; step < 4; step++) {
    if (step > 0) await zoom.click()
    await page.waitForTimeout(700)
    const seen = await names(page, 20.1 + step * 2)
    counts.push(seen.length)
    for (const [i, a] of seen.entries())
      for (const b of seen.slice(i + 1)) {
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || Math.abs(a.y - b.y) >= 12
        expect(apart, `"${a.s}" covers "${b.s}"`).toBe(true)
      }
  }
  // From far only what matters is named; coming closer names more of the agents in view.
  expect(Math.max(...counts)).toBeGreaterThan(8)
  await expectSmooth(page)
  expect(problems).toEqual([])
})

test('every meeting that fits gets its own room', async ({ page }) => {
  await openDemo(page, hub, { scenario: 'crowd', t: 14 })
  const layout = await page.evaluate(() => window.__officemates?.layout())
  expect(layout?.pods).toHaveLength(8)
  expect(layout?.rooms).toBe(4)
  expect(layout?.meetingsInRooms).toBe(4)
})

test('all decisions stand in one list, and a command that was cut can only be denied', async ({ page }) => {
  await openDemo(page, hub, { scenario: 'crowd', t: 20 })
  await page.getByRole('link', { name: /^Needs you/ }).click()
  const cards = page.getByRole('main').getByRole('region', { name: /^Approval needed/ })
  await expect(cards).toHaveCount(4)
  const cut = cards.filter({ hasText: 'cache-warmer' })
  await expect(cut).toContainText('Only the first 52 of 18,052 characters are shown.')
  await expect(cut.getByRole('button', { name: 'Deny' })).toBeEnabled()
  await expect(cut.getByRole('button', { name: 'Allow once' })).toHaveCount(0)
  const elsewhere = cards.filter({ hasText: 'prototype' })
  await expect(elsewhere).toContainText('It asks in its own window on design-ipad. Answer it there.')
  await expect(elsewhere.getByRole('button')).toHaveCount(0)
  await cards.filter({ hasText: 'flaky-test-hunter' }).getByRole('button', { name: 'Deny' }).click()
  await expect(cards).toHaveCount(3)
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('a long command has to be read to its end before it can be allowed', async ({ page }) => {
    await openDemo(page, hub, { scenario: 'crowd', t: 20 })
    const card = page.locator('.pinned').getByRole('region', { name: /^Approval needed/ })
    await expect(card).toContainText('db-migrator')
    const allow = card.getByRole('button', { name: 'Allow once' })
    await expect(card).toContainText('Scroll the text to its end to allow this.')
    await expect(card.getByRole('button', { name: 'Deny' })).toBeEnabled()
    await expect(allow).toBeDisabled()
    await card.locator('.exact').evaluate((el) => el.scrollTo(0, el.scrollHeight))
    await expect(allow).toBeEnabled()
    await expect(card).not.toContainText('Scroll the text')
    // Once read it stays read.
    await card.locator('.exact').evaluate((el) => el.scrollTo(0, 0))
    await expect(allow).toBeEnabled()
  })
})

test('older messages load while scrolling up, and what is on screen stays where it is', async ({ page }) => {
  await openDemo(page, hub, { scenario: 'crowd', t: 10 })
  const stream = page.getByRole('region', { name: 'Messages' })
  const messages = stream.locator('.msg')
  await expect(messages.last()).toBeInViewport()
  const before = await messages.count()
  let moved = 0
  for (let i = 0; i < 6; i++) {
    const first = await stream.evaluate((el) => {
      el.scrollTop = 0
      const row = el.querySelector('.msg') as HTMLElement
      return { id: row.id, top: row.getBoundingClientRect().top }
    })
    await page.waitForTimeout(250)
    const top = await page.locator(`#${first.id}`).evaluate((el) => el.getBoundingClientRect().top)
    moved = Math.max(moved, Math.abs(top - first.top))
  }
  expect(await messages.count()).toBeGreaterThan(before + 100)
  expect(moved).toBeLessThan(2)
  await page.getByRole('button', { name: 'Latest' }).click()
  await expect(messages.last()).toBeInViewport()
})
