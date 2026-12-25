/// <reference lib="dom" />
import { expect, type Locator, type Page, test } from '@playwright/test'
import { openDemo, startUiHub, type UiHub, watchConsole } from './hub'

let hub: UiHub

test.beforeAll(async () => {
  hub = await startUiHub()
})
test.afterAll(async () => {
  await hub?.close()
})

test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })

/** Everything that sticks out of the screen sideways. Lists that scroll by themselves may be wider. */
const tooWide = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const out: string[] = []
    const scrolls = (el: Element | null): boolean =>
      el !== null &&
      (/(auto|scroll|hidden|clip)/.test(getComputedStyle(el).overflowX) || scrolls(el.parentElement))
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 || (r.right <= innerWidth + 1 && r.left >= -1)) continue
      if (!scrolls(el.parentElement))
        out.push(`${el.tagName}.${el.getAttribute('class') ?? ''} ${Math.round(r.right)}`)
    }
    if (document.documentElement.scrollWidth > innerWidth) out.push('the page itself')
    return out
  })

test('one thing at a time: the chat, the list of chats, the office', async ({ page }) => {
  const problems = watchConsole(page)
  await openDemo(page, hub, { t: 3 })
  const nav = page.getByRole('navigation', { name: 'Chats and settings' })
  await expect(nav).toHaveCount(0)
  await page.getByRole('button', { name: 'Show the list of chats' }).tap()
  await nav.getByRole('link', { name: 'reviewer' }).tap()
  await expect(nav).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1, name: 'reviewer' })).toBeVisible()

  await page.getByRole('button', { name: 'Office' }).tap()
  await expect(page.getByRole('complementary', { name: 'Office' })).toBeVisible()
  await page
    .getByRole('complementary', { name: 'Office' })
    .getByRole('button', { name: 'Back to the chat' })
    .tap()
  await expect(page.getByRole('complementary', { name: 'Office' })).toHaveCount(0)
  expect(problems).toEqual([])
})

test('Enter starts a new line, the button sends', async ({ page }) => {
  await openDemo(page, hub, { t: 3 })
  const writing = page.locator('.composer textarea')
  await writing.tap()
  await writing.pressSequentially('one')
  await writing.press('Enter')
  await writing.pressSequentially('two')
  await expect(writing).toHaveValue('one\ntwo')
  await page.getByRole('button', { name: 'Send' }).tap()
  await expect(page.locator('.msg.mine').last()).toContainText('one')
  await expect(writing).toHaveValue('')
})

for (const [name, at, scenario, t] of [
  ['the team chat', '/', 'story', 40],
  ['the team chat of a busy office', '/', 'crowd', 20],
  ['what needs the person', '/needs-you', 'crowd', 20],
  ['the talk between agents', '/talk', 'story', 24],
  ['the computers', '/settings/computers', 'crowd', 20],
  ['the connected apps', '/settings/apps', 'story', 24],
  ['the safety settings', '/settings/safety', 'story', 24],
  ['the activity log', '/settings/activity', 'story', 24],
] as const)
  test(`${name} fits the screen`, async ({ page }) => {
    await openDemo(page, hub, { at, scenario, t })
    await page.waitForTimeout(200)
    expect(await tooWide(page)).toEqual([])
  })

test('the dialogs fit the screen', async ({ page }) => {
  await openDemo(page, hub, { t: 2 })
  await page.getByRole('button', { name: 'Show the list of chats' }).tap()
  await page.getByRole('button', { name: 'Connect an AI' }).tap()
  const dialog = page.getByRole('dialog')
  expect(await tooWide(page)).toEqual([])
  await dialog.getByRole('button', { name: /^Claude Code/ }).tap()
  await expect(dialog).toContainText('officemates join')
  expect(await tooWide(page)).toEqual([])
  await dialog.getByRole('button', { name: 'Connect another AI app instead' }).tap()
  await dialog.getByRole('button', { name: 'Create the connection' }).tap()
  await expect(dialog).toContainText('Bearer omk_')
  expect(await tooWide(page)).toEqual([])
})

const chats = (page: Page): Locator => page.getByRole('navigation', { name: 'Chats and settings' })
const office = (page: Page): Locator => page.getByRole('complementary', { name: 'Office' })
const title = (page: Page, name: string): Locator => page.getByRole('heading', { level: 1, name })
const openChats = (page: Page): Promise<void> =>
  page.getByRole('button', { name: /^Show the list of chats/ }).tap()

test('going back closes the office and the list of chats, and stays in the chat', async ({ page }) => {
  await openDemo(page, hub, { t: 3 })
  await openChats(page)
  await chats(page).getByRole('link', { name: 'frontend' }).tap()
  await expect(title(page, 'frontend')).toBeVisible()

  await page.getByRole('button', { name: 'Office' }).tap()
  await expect(office(page)).toBeVisible()
  await page.goBack()
  await expect(office(page)).toHaveCount(0)
  await expect(title(page, 'frontend')).toBeVisible()

  await openChats(page)
  await expect(chats(page)).toBeVisible()
  await page.goBack()
  await expect(chats(page)).toHaveCount(0)
  await expect(title(page, 'frontend')).toBeVisible()
})

test('closing them in another way leaves nothing to go back through', async ({ page }) => {
  await openDemo(page, hub, { t: 3 })
  await openChats(page)
  await chats(page).getByRole('link', { name: 'frontend' }).tap()
  await expect(title(page, 'frontend')).toBeVisible()
  // With its own button, by picking the chat that is open, and by picking another one.
  await page.getByRole('button', { name: 'Office' }).tap()
  await office(page).getByRole('button', { name: 'Back to the chat' }).tap()
  await expect(office(page)).toHaveCount(0)
  await openChats(page)
  await chats(page).getByRole('link', { name: 'frontend' }).tap()
  await expect(chats(page)).toHaveCount(0)
  await openChats(page)
  await chats(page).getByRole('link', { name: 'reviewer' }).tap()
  await expect(title(page, 'reviewer')).toBeVisible()
  await expect(chats(page)).toHaveCount(0)

  await page.goBack()
  await expect(title(page, 'frontend')).toBeVisible()
  await expect(chats(page)).toHaveCount(0)
  await page.goBack()
  await expect(title(page, 'Team chat')).toBeVisible()
  await expect(chats(page)).toHaveCount(0)
})

test('what is covered cannot be reached, and the focus comes back afterwards', async ({ page }) => {
  await openDemo(page, hub, { t: 3 })
  const main = page.locator('main')
  const focusIn = (sel: string) =>
    page.evaluate((s) => document.activeElement?.closest(s) !== null && document.activeElement !== null, sel)
  const show = page.getByRole('button', { name: 'Office' })
  await show.focus()
  await page.keyboard.press('Enter')
  await expect(office(page)).toBeVisible()
  await expect(main).toHaveAttribute('inert')
  expect(await focusIn('.office')).toBe(true)
  await page.keyboard.press('Escape')
  await expect(office(page)).toHaveCount(0)
  await expect(main).not.toHaveAttribute('inert')
  await expect(show).toBeFocused()

  await openChats(page)
  await expect(main).toHaveAttribute('inert')
  expect(await focusIn('.sidebar')).toBe(true)
  await page.keyboard.press('Tab')
  expect(await focusIn('.sidebar')).toBe(true)
  // Escape in a dialog closes the dialog only.
  await chats(page).getByRole('button', { name: 'Connect an AI' }).tap()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(chats(page)).toBeVisible()
})

test('the office that was open is open after a reload, and closes the same way', async ({ page }) => {
  await openDemo(page, hub, { t: 3 })
  await page.getByRole('button', { name: 'Office' }).tap()
  await expect(office(page)).toBeVisible()
  await page.reload()
  await expect(office(page)).toBeVisible()
  await page.goBack()
  await expect(office(page)).toHaveCount(0)
  await expect(title(page, 'Team chat')).toBeVisible()
})

test('every button in the bar has a name', async ({ page }) => {
  await openDemo(page, hub, { t: 3 })
  await openChats(page)
  await chats(page).getByRole('link', { name: 'frontend' }).tap()
  await page.getByRole('button', { name: 'Details', exact: true }).tap()
  await expect(page.getByRole('dialog', { name: 'frontend' })).toBeVisible()
})

test.describe('on a small phone', () => {
  test.use({ viewport: { width: 360, height: 720 } })

  test('the bar says how much needs the person, and leads there', async ({ page }) => {
    await openDemo(page, hub, { t: 3 })
    // One question waits.
    await expect(page.getByRole('link', { name: '1 thing needs you' })).toBeVisible()
    await openDemo(page, hub, { scenario: 'crowd', t: 20 })
    const needs = page.getByRole('link', { name: /^\d+ things need you$/ })
    const words = (await needs.getAttribute('aria-label')) ?? ''
    await expect(needs).toHaveText(/^\d+$/)
    await expect(page.getByRole('button', { name: `Show the list of chats, ${words}` })).toBeVisible()
    await needs.tap()
    await expect(title(page, 'Needs you')).toBeVisible()
    await expect(needs).toHaveCount(0)
    await expect(page.getByRole('button', { name: `Show the list of chats, ${words}` })).toBeVisible()
  })

  test('the bar of a meeting with a long name keeps every button on the screen', async ({ page }) => {
    await openDemo(page, hub, { t: 24 })
    await openChats(page)
    await chats(page).getByRole('button', { name: 'Start a meeting' }).tap()
    const dialog = page.getByRole('dialog')
    const topic = 'Which of the two payment providers do we keep after the summer, and who moves the data'
    await dialog.getByLabel('What is it about?').fill(topic)
    await dialog.getByRole('checkbox').first().check()
    await dialog.getByRole('button', { name: 'Start the meeting' }).tap()
    await expect(title(page, topic)).toBeVisible()
    await expect(page.getByRole('link', { name: /needs? you$/ })).toBeVisible()
    expect(await tooWide(page)).toEqual([])
    expect((await title(page, topic).boundingBox())?.width ?? 0).toBeGreaterThan(70)
  })
})
