/// <reference lib="dom" />
import { expect, type Locator, type Page, test } from '@playwright/test'
import { openDemo, setTime, signIn, startUiHub, type UiHub } from './hub'

// Dialogs, and the notices that have to be seen with and without one.

let hub: UiHub

test.beforeAll(async () => {
  hub = await startUiHub()
})
test.afterAll(async () => {
  await hub?.close()
})

const QUIET = 3
const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Chats and settings' })
/** A spot beside every dialog. */
const BESIDE = { x: 12, y: 450 }

async function middleOf(l: Locator): Promise<{ x: number; y: number }> {
  const b = await l.boundingBox()
  if (!b) throw new Error('not on the page')
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}

test('a click beside a dialog closes it, a press that began inside does not', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await nav(page).getByRole('link', { name: 'backend' }).click()
  await page.getByRole('main').getByRole('button', { name: 'Details' }).click()
  const dialog = page.getByRole('dialog')
  const name = await middleOf(dialog.getByLabel('Name'))
  // Marking the name with the mouse, and letting go outside.
  await page.mouse.move(name.x, name.y)
  await page.mouse.down()
  await page.mouse.move(BESIDE.x, BESIDE.y, { steps: 4 })
  await page.mouse.up()
  await expect(dialog).toBeVisible()
  await page.mouse.click(BESIDE.x, BESIDE.y)
  await expect(dialog).toHaveCount(0)
})

test('a click beside a dialog does not cost what was typed in it', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await nav(page).getByRole('button', { name: 'Start a meeting' }).click()
  const dialog = page.getByRole('dialog')
  const about = dialog.getByLabel('What is it about?')
  await about.fill('Release 2.0')
  await page.mouse.click(BESIDE.x, BESIDE.y)
  await expect(about).toHaveValue('Release 2.0')
  // With nothing in it, there is nothing to lose.
  await about.fill('')
  await page.mouse.click(BESIDE.x, BESIDE.y)
  await expect(dialog).toHaveCount(0)
  await nav(page).getByRole('button', { name: 'Start a meeting' }).click()
  await about.fill('Release 2.0')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('a click beside a dialog does not cost a token that is shown once', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await nav(page).getByRole('button', { name: 'Connect an AI' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /^Another AI app/ }).click()
  await dialog.getByRole('button', { name: 'Create the connection' }).click()
  await expect(dialog).toContainText('omk_')
  await page.mouse.click(BESIDE.x, BESIDE.y)
  await expect(dialog).toContainText('omk_')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
})

/** From now on the office refuses everything. */
const refuse = async (page: Page): Promise<void> => {
  const json = { error: { code: 'no', message: 'Not today.' } }
  await page.route(/\/api\//, (r) => r.fulfill({ status: 500, json }))
}
/** Nothing lies over the middle of it. */
const onTop = (l: Locator): Promise<boolean> =>
  l.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  })

test('a notice on the page is read out, can be closed and leaves the writing box free', async ({ page }) => {
  await signIn(page, hub)
  await refuse(page)
  await page.goto(`${hub.url}/#/settings/sign-in`)
  const told = await page.locator('.toasts [aria-live="assertive"]').elementHandle()
  await page.getByRole('button', { name: 'Make a sign-in link' }).click()
  const notice = page.locator('.toasts li', { hasText: 'Not today.' })
  await expect(notice).toBeVisible()
  // The region was there before the text, or nobody would hear it.
  expect(await told?.textContent()).toContain('Not today.')
  expect(await onTop(notice)).toBe(true)
  // At the top, right below the tabs.
  const tabs = await page.getByRole('navigation', { name: 'Settings', exact: true }).boundingBox()
  const gap = ((await notice.boundingBox())?.y ?? 0) - ((tabs?.y ?? 0) + (tabs?.height ?? 0))
  expect(gap).toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThan(20)
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
})

test('a notice comes up inside an open dialog, and stays when the dialog closes', async ({ page }) => {
  await signIn(page, hub)
  await nav(page).getByRole('button', { name: 'Connect an AI' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /^Another AI app/ }).click()
  await dialog.getByLabel('Its name in the office').fill('helper')
  await dialog.getByRole('button', { name: 'Create the connection' }).click()
  await expect(dialog).toContainText('omk_')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await nav(page).getByRole('link', { name: 'helper' }).click()
  await page.getByRole('main').getByRole('button', { name: 'Details' }).click()

  await refuse(page)
  const told = await dialog.locator('.toasts [aria-live="assertive"]').elementHandle()
  await dialog.getByRole('switch', { name: 'Other agents may write to it' }).click()
  const notice = dialog.locator('li', { hasText: 'Not today.' })
  await expect(notice).toBeVisible()
  expect(await told?.textContent()).toContain('Not today.')
  expect(await onTop(notice)).toBe(true)
  await expect(page.locator('.toasts li')).toHaveCount(1)
  // It goes on outside when the dialog closes, and can be closed there.
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await page.locator('.notices li').getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.locator('.toasts li')).toHaveCount(0)
  await page.getByRole('main').getByRole('button', { name: 'Details' }).click()
  await dialog.getByRole('switch', { name: 'Other agents may write to it' }).click()
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
  await expect(dialog).toBeVisible()
})

/** Every text that comes into a live region for something that waits, in order. */
const listen = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const heard: string[] = []
    Object.assign(window, { heard })
    new MutationObserver((changes) => {
      for (const c of changes)
        for (const n of c.addedNodes)
          if (
            c.target instanceof Element &&
            c.target.closest('[aria-live]') &&
            n.textContent?.includes('approval')
          )
            heard.push(n.textContent)
    }).observe(document.body, { subtree: true, childList: true })
  })
const heard = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { heard: string[] }).heard)

for (const dialog of [false, true])
  test(`a new request for approval is told once${dialog ? ', in an open dialog too' : ''}`, async ({
    page,
  }) => {
    await openDemo(page, hub, { t: 20 })
    if (dialog) await nav(page).getByRole('button', { name: 'Connect an AI' }).click()
    await listen(page)
    await setTime(page, 22.4)
    await expect.poll(() => heard(page)).toEqual(['db-migrator needs your approval'])
    await setTime(page, 22.8)
    await page.waitForTimeout(200)
    expect(await heard(page)).toEqual(['db-migrator needs your approval'])
  })

test('what waited before the page was open is not told', async ({ page }) => {
  await openDemo(page, hub, { t: 24 })
  await expect(page.getByRole('region', { name: /^Approval needed/ })).toBeVisible()
  await expect(page.locator('[aria-live]', { hasText: 'needs your approval' })).toHaveCount(0)
})
