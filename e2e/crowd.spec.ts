/// <reference lib="dom" />
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { CROWD, CROWD_RESTORE } from '../web/src/dev/fixture'
import { SHOTS, startUiHub, type UiHub, waitReady, watchConsole } from './hub'

// A busy hub (?fixture=crowd): 8 machines, 30 agents, 5 meetings for 4 rooms, three blocking approvals at
// once (one a seven-line restore script), an agent waiting for input and a prompt in an agent's terminal.

let hub: UiHub
/** Cards on screen (a replaced card fades out for a moment and is not counted). */
const LIVE_CARD = '.card-layer .ocard-pos:not(.ocard-leave) .ocard'

test.beforeAll(async () => {
  hub = await startUiHub()
})

test.afterAll(async () => {
  await hub?.close()
})

interface Box {
  x: number
  y: number
  w: number
  h: number
}

const meets = (a: Box, b: Box) =>
  a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1

async function cardBoxes(page: Page): Promise<(Box & { name: string; quiet: boolean })[]> {
  return page.locator('.card-layer .ocard-pos:not(.ocard-leave) .ocard').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect()
      return {
        x: r.x,
        y: r.y,
        w: r.width,
        h: r.height,
        name: el.querySelector('.ocard-name')?.textContent ?? '',
        quiet: (el as HTMLElement).dataset.quiet !== undefined,
      }
    }),
  )
}

/** Records the canvas position of every agent name drawn in a name tag. */
async function hookNames(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __names: { s: string; x: number; y: number }[] }
    w.__names = []
    const orig = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (s: string, x: number, y: number, mw?: number) {
      if (this.font.startsWith('760')) {
        const m = this.getTransform()
        const d = window.devicePixelRatio || 1
        w.__names.push({ s, x: (m.a * x + m.c * y + m.e) / d, y: (m.b * x + m.d * y + m.f) / d })
      }
      return mw === undefined ? orig.call(this, s, x, y) : orig.call(this, s, x, y, mw)
    }
  })
}

test('crowd: approval cards never overlap, a long command must be expanded before Allow', async ({
  page,
}) => {
  const problems = watchConsole(page)
  await hookNames(page)
  await page.goto(`${hub.url}/?fixture=crowd&t=20&theme=day&paused=1&panel=0`)
  await waitReady(page)
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(SHOTS, 'crowd-approvals.png') })

  // Three decisions plus a quiet terminal prompt: no card covers another (or its buttons).
  const boxes = await cardBoxes(page)
  expect(
    boxes.filter((b) => !b.quiet).length + (await page.locator('.ocard-nav:visible').count()),
  ).toBeGreaterThanOrEqual(1)
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++)
      expect(meets(boxes[i] as Box, boxes[j] as Box), `${boxes[i]?.name} / ${boxes[j]?.name}`).toBe(false)

  // A two-line command shows both lines (the old card showed only the first, next to a live Allow).
  const two = page.locator(LIVE_CARD, {
    has: page.locator('.ocard-name', { hasText: 'cache-warmer' }),
  })
  await expect(two.locator('.ocard-cmd .ln')).toHaveCount(2)
  await expect(two.locator('.ocard-cmd')).toContainText('rm -rf /var/lib/postgresql/data/*')
  await expect(two.getByRole('button', { name: /^Allow/ })).toBeEnabled()

  // The seven-line script: every line is on the card, the band says how long it is, Allow waits.
  const card = page.locator(LIVE_CARD, {
    has: page.locator('.ocard-name', { hasText: 'db-migrator' }),
  })
  await expect(card).toBeVisible()
  await expect(card.locator('.ocard-cmd .ln')).toHaveCount(7)
  await expect(card.locator('.ocard-lines')).toHaveText('7 lines')
  const allow = card.getByRole('button', { name: /^Allow/ })
  const deny = card.getByRole('button', { name: /^Deny/ })
  await expect(allow).toBeDisabled()
  await expect(deny).toBeEnabled()
  const more = card.getByRole('button', { name: /^\+\d+ more lines?$/ })
  await expect(more).toBeVisible()
  await more.click()
  // (expanded, the tall card may no longer fit next to the others: then all three share one queue card)
  await expect(allow).toBeEnabled()
  await expect(card.locator('.ocard-lines')).toBeHidden()
  for (const line of CROWD_RESTORE.split('\n'))
    await expect(card.locator('.ocard-cmd')).toContainText(line.trim())
  await page.screenshot({ path: join(SHOTS, 'crowd-approval-expanded.png') })

  // Nothing to decide on a terminal prompt or a wait: quiet cards, below the others, no buttons.
  const quiet = page.locator(`${LIVE_CARD}[data-quiet]`)
  if ((await quiet.count()) > 0) {
    await expect(quiet.first().locator('.ocard-actions')).toBeHidden()
    const z = await quiet.first().evaluate((el) => getComputedStyle(el.parentElement as HTMLElement).zIndex)
    expect(Number(z)).toBeLessThan(3)
  }

  // Name tags never sit under the HUD, the toolbar, the legend or a toast (checked on a fresh frame).
  const agentNames = new Set(CROWD.flatMap((m) => m.agents))
  const names = (
    await page.evaluate(() => {
      const w = window as unknown as { __names: { s: string; x: number; y: number }[] }
      w.__names = []
      window.__officemates?.setTime(20.05)
      return w.__names
    })
  ).filter((n) => agentNames.has(n.s))
  const chrome = await page.locator('[data-chrome]').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    }),
  )
  expect(names.length).toBeGreaterThan(10)
  for (const n of names)
    for (const c of chrome)
      expect(
        meets({ x: n.x, y: n.y - 4, w: 8, h: 8 }, c),
        `${n.s} at ${n.x.toFixed(0)},${n.y.toFixed(0)}`,
      ).toBe(false)

  // Review opens the Approvals tab with every request in full.
  await card.getByRole('button', { name: 'Review' }).click()
  await expect(page.getByRole('tab', { name: /^Approvals/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.panel-body')).toContainText('pg_basebackup')
  const ms = await page.evaluate(() => window.__officemates?.frameMs() ?? 99)
  console.log(`crowd office: ${ms.toFixed(2)} ms per frame`)
  expect(ms).toBeLessThan(30)
  expect(problems).toEqual([])
})

test('crowd: the meeting without a room shows a huddle badge linking its members', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __texts: string[] }
    w.__texts = []
    const orig = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (s: string, x: number, y: number, mw?: number) {
      w.__texts.push(s)
      return mw === undefined ? orig.call(this, s, x, y) : orig.call(this, s, x, y, mw)
    }
  })
  await page.goto(`${hub.url}/?fixture=crowd&t=14&theme=day&paused=1&panel=0`)
  await waitReady(page)
  await page.waitForTimeout(400)
  const info = await page.evaluate(() => window.__officemates?.layout())
  expect(info?.rooms).toBe(4)
  expect(info?.meetingsInRooms).toBe(4)
  const texts = await page.evaluate(() => {
    const w = window as unknown as { __texts: string[] }
    w.__texts = []
    window.__officemates?.setTime(14.05)
    return w.__texts
  })
  expect(texts).toContain('Bot traffic')
  expect(texts.some((t) => t.startsWith('huddle'))).toBe(true)
  await page.screenshot({ path: join(SHOTS, 'crowd-meetings.png') })
})

test('crowd on a phone: decisions dock under the HUD as one queue card', async ({ browser }) => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  })
  const page = await ctx.newPage()
  const problems = watchConsole(page)
  await page.goto(`${hub.url}/?fixture=crowd&t=20&theme=day&paused=1`)
  await waitReady(page)
  await page.waitForTimeout(600)
  const docked = page.locator('.card-layer .ocard-pos.docked .ocard')
  await expect(docked).toHaveCount(1)
  await expect(docked.locator('.ocard-title')).toHaveText(/3 approvals waiting/i)
  await expect(docked.locator('.ocard-pos-n')).toHaveText('1/3')
  const hud = await page.locator('.hud .stats').boundingBox()
  const box = await docked.boundingBox()
  expect(box?.y ?? 0).toBeGreaterThanOrEqual((hud?.y ?? 0) + (hud?.height ?? 0) - 1)
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
  await page.screenshot({ path: join(SHOTS, 'crowd-phone-queue.png') })
  const first = await docked.locator('.ocard-name').textContent()
  await docked.getByRole('button', { name: 'Next approval' }).click()
  await expect(docked.locator('.ocard-pos-n')).toHaveText('2/3')
  await expect(docked.locator('.ocard-name')).not.toHaveText(first ?? '')
  await ctx.close()
  expect(problems).toEqual([])
})
