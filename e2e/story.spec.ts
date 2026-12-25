/// <reference lib="dom" />
import { expect, type Locator, type Page, test } from '@playwright/test'
import { expectSmooth, openDemo, sent, setTime, startUiHub, type UiHub, watchConsole } from './hub'

// What a person does in the office, against the simulated small team. A real hub serves the page, so its
// security headers apply.

let hub: UiHub

test.beforeAll(async () => {
  hub = await startUiHub()
})
test.afterAll(async () => {
  await hub?.close()
})

/** Everybody is in, and nothing but a question waits. */
const QUIET = 3

const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Chats and settings' })
const title = (page: Page, name: string): Locator =>
  page.getByRole('main').getByRole('heading', { level: 1, name, exact: true })
const writing = (page: Page): Locator => page.locator('.composer textarea')
const recipients = (page: Page): Locator => page.locator('.recipients')
const send = async (page: Page, text: string): Promise<void> => {
  await writing(page).pressSequentially(text)
  await writing(page).press('Enter')
}

test('shows the chat, everybody in the office and what each one does', async ({ page }) => {
  const problems = watchConsole(page)
  await openDemo(page, hub)
  await expect(title(page, 'Team chat')).toBeVisible()
  for (const name of ['frontend', 'designer', 'backend', 'db-migrator', 'reviewer'])
    await expect(nav(page).getByRole('link', { name })).toBeVisible()
  await expect(page.locator('.right-now li')).toHaveCount(5)
  await expect(page.locator('.right-now li', { hasText: 'db-migrator' })).toContainText('Needs your approval')
  await expect(page.getByRole('img', { name: /5 agents on 3 computers/ })).toBeVisible()
  await expectSmooth(page)
  expect(problems).toEqual([])
})

test('a tag picks who gets the message, and the answer comes back into the chat', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await expect(recipients(page)).toContainText('Everyone')
  await writing(page).pressSequentially('@fr')
  const options = page.getByRole('listbox', { name: 'Agents to tag' }).getByRole('option')
  // Machines are found by name too, but an agent that starts with these letters comes first.
  await expect(options.first()).toContainText('frontend')
  await writing(page).press('Enter')
  await expect(writing(page)).toHaveValue('@frontend ')
  await expect(recipients(page)).toHaveText(/^To\s*frontend$/)

  await send(page, 'how far is the cart page?')
  const [frame] = await sent(page)
  expect(frame).toMatchObject({ t: 'operator.say', text: '@frontend how far is the cart page?' })
  expect(frame?.recipients).toHaveLength(1)
  await expect(writing(page)).toHaveValue('')
  // Who was tagged stays picked, so the next message needs no tag.
  await expect(recipients(page)).toHaveText(/^To\s*frontend$/)
  await setTime(page, QUIET + 2)
  await expect(page.locator('.still-to-answer')).toContainText('frontend is working: thinking')

  await setTime(page, 14)
  await expect(
    page.locator('.msg', { hasText: 'The cart shows totals with the currency now.' }),
  ).toBeVisible()
  await expect(page.locator('.still-to-answer')).toHaveCount(0)
})

test('everyone gets a message without a tag, and nobody else the one with several', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await send(page, 'Good morning')
  await send(page, '@backend @reviewer please look at the API')
  const frames = await sent(page)
  expect(frames.map((f) => (f.recipients as string[]).length)).toEqual([5, 2])
  await page.getByRole('button', { name: 'Remove reviewer' }).click()
  await expect(recipients(page)).toHaveText(/^To\s*backend$/)
})

test('a name nobody has is asked about before anything is sent', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await send(page, '@bakend is it done?')
  await expect(page.getByRole('alert')).toContainText('Nobody here is called bakend.')
  expect(await sent(page)).toEqual([])
  await page.getByRole('button', { name: 'Use @backend' }).click()
  await expect(writing(page)).toHaveValue('@backend is it done?')
  await writing(page).press('Enter')
  expect(await sent(page)).toMatchObject([{ text: '@backend is it done?' }])
})

test('a question from an agent is answered right where it stands', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  const question = page.locator('.msg', { hasText: 'Should I fill in EUR, or leave them empty?' })
  await question.getByRole('button', { name: 'Answer' }).click()
  await expect(page.locator('.replying')).toContainText('Should I fill in EUR')
  await send(page, 'Leave them empty')
  const [frame] = await sent(page)
  expect(frame).toMatchObject({ t: 'operator.say', text: 'Leave them empty' })
  expect(frame?.replyTo).toMatch(/^m_/)
  await expect(question.getByRole('button', { name: 'Answer' })).toHaveCount(0)
})

test('an approval shows the exact command, and one click decides it once', async ({ page }) => {
  const problems = watchConsole(page)
  await openDemo(page, hub, { t: 22.4 })
  const card = page.getByRole('region', { name: /^Approval needed/ })
  await expect(card).toContainText('ALTER TABLE orders ADD COLUMN currency char(3)')
  await expect(card).toContainText('Started by a message from backend@frankfurt-api')
  const allow = card.getByRole('button', { name: 'Allow once' })
  // For a moment after it appears the card cannot be clicked: somebody may have aimed at something else.
  await expect(allow).toBeEnabled()
  expect((await allow.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(36)
  await allow.dblclick()
  const frames = await sent(page)
  expect(frames).toHaveLength(1)
  expect(frames[0]).toMatchObject({ t: 'approval.decide', decision: 'allow' })
  await expect(card).toHaveCount(0)
  await expect(page.locator('.event', { hasText: 'db-migrator' }).last()).toContainText('You allowed it')
  expect(problems).toEqual([])
})

test('a pause holds everything and denies what waits', async ({ page }) => {
  await openDemo(page, hub, { t: 22.4 })
  await nav(page).getByRole('button', { name: 'Pause' }).click()
  await expect(page.locator('.strip')).toContainText('Your AIs are paused')
  await expect(page.locator('.event', { hasText: 'Denied, because the office was paused' })).toBeVisible()
  await page.locator('.strip').getByRole('button', { name: 'Resume' }).click()
  await expect(page.locator('.strip')).toHaveCount(0)
  expect((await sent(page)).map((f) => f.action)).toEqual(['pause', 'resume'])
})

test('connects a computer: one command, a check, and the first agent', async ({ page }) => {
  await openDemo(page, hub, { t: 2 })
  await nav(page).getByRole('button', { name: 'Connect an AI' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /^Claude Code/ }).click()
  const command = dialog.getByRole('region', { name: 'Command to run on the computer' })
  await expect(command).toContainText(/officemates join https:\/\/\S+ \S+ --allow read/)
  await dialog.getByRole('radio', { name: /^Give it work/ }).check()
  await expect(command).toContainText('--allow work')

  await setTime(page, 5)
  await expect(dialog).toContainText('studio-imac wants to join.')
  await expect(dialog.locator('.fingerprint')).toHaveText(/^[0-9a-z]{4}(-[0-9a-z]{4}){3}$/)
  await dialog.getByRole('button', { name: 'It is the same, let it in' }).click()
  await expect(dialog).toContainText('Waiting for the first one.')
  await setTime(page, 11)
  await expect(dialog).toContainText('retoucher is here.')
  await dialog.getByRole('button', { name: 'Say hello' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(title(page, 'retoucher')).toBeVisible()
  await expect(writing(page)).toHaveValue('Hi! What are you working on?')
})

test('connects an app over MCP, and shows its token once', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await nav(page).getByRole('button', { name: 'Connect an AI' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /^Another AI app/ }).click()
  await dialog.getByText('Codex', { exact: true }).click()
  await expect(dialog.getByLabel('Its name in the office')).toHaveValue('codex')
  await dialog.getByRole('button', { name: 'Create the connection' }).click()
  const setup = dialog.getByRole('region', { name: 'Setup for Codex' })
  await expect(setup).toContainText('[mcp_servers.officemates]')
  await expect(setup).toContainText(/Bearer omk_[\w-]{43}/)
  await setTime(page, 9)
  await expect(dialog.getByRole('region', { name: 'What to tell the app' })).toContainText('Join the office.')
  await expect(setup).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(nav(page).getByRole('link', { name: 'codex' })).toBeVisible()
  await page.goto(`${page.url().split('#')[0]}#/settings/apps`)
  await expect(page.getByRole('main')).toContainText('codex')
  await expect(page.getByRole('main')).not.toContainText('omk_')
})

test('reads a meeting, speaks in it and ends it', async ({ page }) => {
  await openDemo(page, hub)
  await nav(page).getByRole('link', { name: 'Orders API' }).click()
  await expect(title(page, 'Orders API')).toBeVisible()
  await send(page, 'Ship it when the tests pass.')
  const [said] = await sent(page)
  expect(said).toMatchObject({
    t: 'operator.say',
    to: { kind: 'room' },
    text: 'Ship it when the tests pass.',
  })
  await page.getByRole('main').getByRole('button', { name: 'End', exact: true }).click()
  await expect(page.locator('.read-only')).toHaveText('This meeting is over.')
})

test('starts a meeting with the agents that were picked', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await nav(page).getByRole('button', { name: 'Start a meeting' }).click()
  const dialog = page.getByRole('dialog', { name: 'Start a meeting' })
  const start = dialog.getByRole('button', { name: 'Start the meeting' })
  await expect(start).toBeDisabled()
  await dialog.getByLabel('What is it about?').fill('Release 2.0')
  await dialog.getByRole('checkbox', { name: /backend/ }).check()
  await dialog.getByRole('checkbox', { name: /reviewer/ }).check()
  await start.click()
  await expect(title(page, 'Release 2.0')).toBeVisible()
  expect(await sent(page)).toMatchObject([{ t: 'meeting.start', topic: 'Release 2.0' }])
})

test('renames an agent, and the new name can be tagged', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await nav(page).getByRole('link', { name: 'backend' }).click()
  await page.getByRole('button', { name: 'Details' }).click()
  const dialog = page.getByRole('dialog', { name: 'backend' })
  await dialog.getByLabel('Name').fill('api')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('dialog', { name: 'api' })).toContainText('You tag it with @api.')
  await page.keyboard.press('Escape')
  await expect(nav(page).getByRole('link', { name: 'api' })).toBeVisible()
})

test('opens a file that an agent shared', async ({ page }) => {
  await openDemo(page, hub, { t: 37 })
  await page
    .getByRole('main')
    .getByRole('button', { name: /orders\.openapi\.yaml/ })
    .click()
  const dialog = page.getByRole('dialog', { name: 'orders.openapi.yaml' })
  await expect(dialog).toContainText('openapi: 3.1.0')
  await expect(dialog).toContainText('Shared by backend')
})

test('every settings page opens, and the colors stay after a reload', async ({ page }) => {
  const problems = watchConsole(page)
  await openDemo(page, hub, { at: '/settings/computers' })
  const tabs = page.getByRole('navigation', { name: 'Settings' })
  await expect(page.getByRole('main')).toContainText('macbook-pro')
  await tabs.getByRole('link', { name: 'Apps' }).click()
  await expect(page.getByRole('button', { name: 'Connect an app' })).toBeVisible()
  await tabs.getByRole('link', { name: 'Safety' }).click()
  await expect(page.getByRole('switch', { name: 'Pause everything' })).not.toBeChecked()
  await page.getByLabel('A meeting ends after').fill('0')
  await expect(page.getByRole('alert')).toHaveText('Pick a number from 2 to 500.')
  await tabs.getByRole('link', { name: 'Activity' }).click()
  await expect(page.locator('.log')).toContainText('Let macbook-pro in')
  await tabs.getByRole('link', { name: 'Look' }).click()
  await page.getByRole('radio', { name: 'Night' }).check()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'night')
  await page.goto(`${hub.url}/?fixture=1&paused=1`)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'night')
  expect(problems).toEqual([])
})

test('a click on somebody in the office opens the chat with them', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  const canvas = page.locator('.scene canvas')
  const box = await canvas.boundingBox()
  const at = await page.evaluate(() => window.__officemates?.agentAt('designer') ?? null)
  await page.mouse.click((box?.x ?? 0) + (at?.x ?? 0), (box?.y ?? 0) + (at?.y ?? 0) + 6)
  await expect(title(page, 'designer')).toBeVisible()
})

test('works from the keyboard alone', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET, at: '/settings/look' })
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Skip to the chat' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main')).toBeFocused()

  const connect = nav(page).getByRole('button', { name: 'Connect an AI' })
  await connect.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(connect).toBeFocused()

  await nav(page).getByRole('link', { name: 'Team chat' }).focus()
  await page.keyboard.press('Enter')
  await expect(writing(page)).toBeFocused()
  await writing(page).pressSequentially('@')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Tab')
  await expect(writing(page)).toHaveValue(/^@[a-z-]+ $/)
  await page.keyboard.press('Shift+Enter')
  await expect(writing(page)).toHaveValue(/\n$/)
  expect(await sent(page)).toEqual([])
})
