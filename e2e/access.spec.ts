/// <reference lib="dom" />
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { openDemo, startUiHub, type UiHub } from './hub'

// Every page against the rules of WCAG 2.2, levels A and AA, that a program can check.

let hub: UiHub

test.beforeAll(async () => {
  hub = await startUiHub()
})
test.afterAll(async () => {
  await hub?.close()
})

async function problems(page: Page): Promise<string[]> {
  // Buttons of a new approval stay off for a moment, and things fade in: both are measured afterwards.
  for (const deny of await page.getByRole('button', { name: 'Deny' }).all()) await expect(deny).toBeEnabled()
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  return violations.flatMap((v) =>
    v.nodes.map(
      (n) => `${v.id}: ${n.target.join(' ')}: ${n.failureSummary?.split('\n')[1]?.trim() ?? v.help}`,
    ),
  )
}

test.use({ reducedMotion: 'reduce' })

for (const theme of ['day', 'night'] as const) {
  for (const at of [
    '/',
    '/needs-you',
    '/talk',
    '/settings/computers',
    '/settings/apps',
    '/settings/safety',
    '/settings/activity',
    '/settings/look',
  ])
    test(`${at} by ${theme}`, async ({ page }) => {
      await openDemo(page, hub, { theme, at })
      expect(await problems(page)).toEqual([])
    })

  test(`dialogs by ${theme}`, async ({ page }) => {
    await openDemo(page, hub, { theme, t: 2 })
    const connect = page.getByRole('button', { name: 'Connect an AI' })
    await connect.click()
    expect(await problems(page)).toEqual([])
    await page.getByRole('button', { name: /^Claude Code/ }).click()
    await expect(page.getByRole('dialog')).toContainText('officemates join')
    expect(await problems(page)).toEqual([])
    await page.getByRole('button', { name: 'Connect another AI app instead' }).click()
    expect(await problems(page)).toEqual([])
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Start a meeting' }).click()
    expect(await problems(page)).toEqual([])
    await page.keyboard.press('Escape')
    await page.getByRole('link', { name: 'backend' }).click()
    expect(await problems(page)).toEqual([])
    await page.getByRole('button', { name: 'Details' }).click()
    expect(await problems(page)).toEqual([])
  })
}

test('the sign-in page', async ({ page }) => {
  await page.goto(`${hub.url}/`)
  await expect(page.getByRole('heading', { name: 'Welcome to the office' })).toBeVisible()
  expect(await problems(page)).toEqual([])
})
