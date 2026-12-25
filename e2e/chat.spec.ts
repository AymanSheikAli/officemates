/// <reference lib="dom" />
import { expect, type Locator, type Page, test } from '@playwright/test'
import { openDemo, sent, setTime, startUiHub, type UiHub } from './hub'

// How the chat shows names and text, and what the writing box says and does.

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
const writing = (page: Page): Locator => page.locator('.composer textarea')
const recipients = (page: Page): Locator => page.locator('.recipients')
const send = async (page: Page, text: string): Promise<void> => {
  await writing(page).fill(text)
  await writing(page).press('Enter')
}

/** Gives `from` a new name, as a person does it. */
async function rename(page: Page, from: string, to: string): Promise<void> {
  await nav(page).getByRole('link', { name: from }).click()
  await page.getByRole('main').getByRole('button', { name: 'Details' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Name').fill(to)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('dialog', { name: to })).toBeVisible()
}

test('a line about an approval looks like the lines around it', async ({ page }) => {
  await openDemo(page, hub, { t: 20 })
  await send(page, '@db-migrator can you run the migration?')
  await setTime(page, 22.4)
  const line = page.locator('.still-to-answer li', { hasText: 'db-migrator' })
  await expect(line).toContainText('approval')
  await expect(line).toHaveCSS('border-top-width', '0px')
  await expect(line).toHaveCSS('border-top-left-radius', '0px')
  await expect(line).toHaveCSS('padding-left', '4px')
})

test('two agents with one name are told apart wherever one of them is meant', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await rename(page, 'reviewer', 'backend')
  const dialog = page.getByRole('dialog', { name: 'backend' })
  const help = await dialog.getByText(/^You tag it with/).textContent()
  const tag = /@(backend@[\w-]+)\./.exec(help ?? '')?.[1] ?? 'no computer in the help line'
  await page.keyboard.press('Escape')
  await expect(writing(page)).toHaveAttribute('aria-label', `Message ${tag}`)

  await nav(page).getByRole('link', { name: 'Team chat' }).click()
  await send(page, `@${tag} please have a look`)
  await expect(recipients(page)).toHaveText(new RegExp(`^To\\s*${tag}$`))
  await expect(writing(page)).toHaveAttribute('placeholder', new RegExp(`^Message (${tag}|this agent)$`))
  await expect(page.locator('.msg.mine .by').last()).toContainText(`to ${tag}`)
  await setTime(page, QUIET + 2)
  await expect(page.locator('.still-to-answer')).toContainText(tag)
  // A name nobody shares stays short.
  await send(page, '@frontend and you?')
  await expect(recipients(page)).toHaveText(/^To\s*frontend$/)
})

test('Enter sends when the name is there in full, and completes it when it is not', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await writing(page).pressSequentially('good morning @backend')
  await expect(page.getByRole('listbox')).toBeVisible()
  await writing(page).press('Enter')
  await expect(writing(page)).toHaveValue('')
  expect(await sent(page)).toMatchObject([{ t: 'operator.say', text: 'good morning @backend' }])

  await rename(page, 'reviewer', 'backend-2')
  await page.keyboard.press('Escape')
  await nav(page).getByRole('link', { name: 'Team chat' }).click()
  await writing(page).pressSequentially('and you @backend')
  await writing(page).press('Enter')
  await expect(writing(page)).toHaveValue(/^and you @backend(-2)? $/)
  await expect(page.getByRole('listbox')).toHaveCount(0)
})

test('text that runs from the right is shown that way, and code is not', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  const text = [
    '@backend \u05e9\u05dc\u05d5\u05dd `npm test`',
    '',
    '- \u05d0\u05d7\u05d3',
    '- two',
    '',
    '```',
    'npm run build',
    '```',
    '',
    'And in English.',
  ].join('\n')
  await send(page, text)
  const md = page.locator('.msg.mine .md').last()
  const dir = (sel: string) =>
    md.locator(sel).evaluateAll((els) => els.map((e) => getComputedStyle(e).direction))
  expect(await dir('> p')).toEqual(['rtl', 'ltr'])
  expect(await dir('li')).toEqual(['rtl', 'ltr'])
  expect(await dir('code')).toEqual(['ltr', 'ltr'])
  // The sign of a list item stands on the side where its text begins, inside the bubble.
  const side = await md
    .locator('li')
    .evaluateAll((els) => els.map((e) => [getComputedStyle(e).marginLeft, getComputedStyle(e).marginRight]))
  expect(side).toEqual([
    ['0px', '24px'],
    ['24px', '0px'],
  ])
})

test('the colored names stay behind the text of the box in every direction', async ({ page }) => {
  await openDemo(page, hub, { t: QUIET })
  await writing(page).fill('\u05e9\u05dc\u05d5\u05dd @backend \u05db\u05df\nand @frontend too\n@reviewer')
  const layers = await page.locator('.composer .grow').evaluate((grow) =>
    ['.behind', 'textarea'].map((sel) => {
      const el = grow.querySelector(sel) as HTMLElement
      const css = getComputedStyle(el)
      const { x, y, width } = el.getBoundingClientRect()
      return [css.unicodeBidi, css.textAlign, css.direction, css.font, x, y, width]
    }),
  )
  expect(layers[0]).toEqual(layers[1])
  // The first line begins at the right edge, the second at the left.
  const box = await page.locator('.composer .behind').boundingBox()
  const tags = await page
    .locator('.composer .behind .tag')
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left))
  expect(tags).toHaveLength(3)
  expect(tags[0]).toBeGreaterThan((box?.x ?? 0) + (box?.width ?? 0) / 2)
  expect(tags[1]).toBeLessThan((box?.x ?? 0) + 80)
})

/** How much wider the hint is than the room for it. */
const cutOff = (page: Page): Promise<number> =>
  writing(page).evaluate((el) => {
    const css = getComputedStyle(el)
    const pen = document.createElement('canvas').getContext('2d')
    if (!pen) throw new Error('no canvas')
    pen.font = css.font
    const room = el.clientWidth - Number.parseFloat(css.paddingLeft) - Number.parseFloat(css.paddingRight)
    return Math.max(0, pen.measureText((el as HTMLTextAreaElement).placeholder).width - room)
  })

async function hintsFit(page: Page): Promise<void> {
  await expect(writing(page)).toHaveAttribute('placeholder', 'Message all, or @ a name')
  expect(await cutOff(page)).toBe(0)
  await writing(page).fill('@db-migrator @frontend hello')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(writing(page)).toHaveAttribute('placeholder', 'Message these 2 agents')
  expect(await cutOff(page)).toBe(0)
  const menu = page.getByRole('button', { name: /^Show the list of chats/ })
  if (await menu.isVisible()) await menu.click()
  await nav(page).getByRole('link', { name: 'Orders API' }).click()
  await expect(writing(page)).toHaveAttribute('placeholder', 'Message the meeting')
  expect(await cutOff(page)).toBe(0)
}

test('the hint in the box fits beside the widest office', async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 800 })
  await openDemo(page, hub)
  await page.getByRole('separator').focus()
  for (let i = 0; i < 60; i++) await page.keyboard.press('ArrowLeft')
  await hintsFit(page)
})

test.describe('on a small phone', () => {
  test.use({ viewport: { width: 360, height: 720 }, isMobile: true, hasTouch: true })

  test('the hint in the box fits', async ({ page }) => {
    await openDemo(page, hub)
    await hintsFit(page)
  })
})
