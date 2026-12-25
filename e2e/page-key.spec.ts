/// <reference lib="dom" />
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type Page, test } from '@playwright/test'
import { signIn, startUiHub, type UiHub, waitReady } from './hub'

// A session needs the cookie and the page key. The browser sends the first to every port of a computer, and
// keeps the second with the page of the office.

let hub: UiHub
test.beforeAll(async () => {
  hub = await startUiHub()
})
test.afterAll(async () => {
  await hub?.close()
})

const welcome = (page: Page) => page.getByRole('heading', { name: 'Welcome to the office' })

test('another web server on this computer cannot use the sign-in', async ({ page }) => {
  let cookie: string | undefined
  const other = createServer((req, res) => {
    cookie ??= req.headers.cookie
    res.setHeader('content-type', 'text/html')
    res.end('<title>Another app</title>')
  })
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r))
  try {
    await signIn(page, hub)
    await page.goto(`http://127.0.0.1:${(other.address() as AddressInfo).port}/`)
    // The browser did hand it over.
    expect(cookie).toMatch(/om_session=/)
    expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([])
    const res = await fetch(`${hub.url}/api/login-links`, {
      method: 'POST',
      headers: { cookie: cookie ?? '', origin: hub.url, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(401)
    // The page itself is still signed in.
    await page.goto(hub.url)
    await waitReady(page)
    await expect(page.getByRole('heading', { level: 1, name: 'Team chat' })).toBeVisible()
  } finally {
    other.close()
  }
})

test('a browser that has only the cookie is asked to sign in again', async ({ page }) => {
  await signIn(page, hub)
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await expect(welcome(page)).toBeVisible()
  await signIn(page, hub)
  await page.reload()
  await waitReady(page)
})

test('without storage the sign-in lasts as long as the page', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('denied', 'SecurityError')
      },
    })
  })
  await signIn(page, hub)
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await page.reload()
  await expect(welcome(page)).toBeVisible()
})
