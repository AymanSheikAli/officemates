/// <reference lib="dom" />
import { expect, type Page, test } from '@playwright/test'
import { Device } from './devices'
import { openDemo, signIn, startUiHub, type UiHub, watchConsole } from './hub'

// The office moves: people walk, sit down and type, and their name tags go with them.

let hub: UiHub

test.beforeAll(async () => {
  hub = await startUiHub()
})
test.afterAll(async () => {
  await hub?.close()
})

interface Region {
  x: number
  y: number
  w: number
  h: number
}

/** How much a part of the office changes within `ms`: the mean difference per color, 0 to 255. */
const change = (page: Page, region: Region, ms: number): Promise<number> =>
  page.evaluate(
    async ({ region, ms }) => {
      const canvas = document.querySelector('.scene canvas') as HTMLCanvasElement
      const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
      const k = canvas.width / canvas.clientWidth
      const grab = () =>
        ctx.getImageData(region.x * k, region.y * k, Math.round(region.w * k), Math.round(region.h * k)).data
      const frame = () => new Promise((done) => requestAnimationFrame(done))
      await frame()
      const a = grab()
      await new Promise((done) => setTimeout(done, ms))
      await frame()
      const b = grab()
      let sum = 0
      for (let i = 0; i < a.length; i++) sum += i % 4 === 3 ? 0 : Math.abs((a[i] ?? 0) - (b[i] ?? 0))
      return sum / ((a.length / 4) * 3)
    },
    { region, ms },
  )

const around = (at: { x: number; y: number } | null, size: number): Region => ({
  x: Math.max(0, (at?.x ?? 0) - size / 2),
  y: Math.max(0, (at?.y ?? 0) - size / 2),
  w: size,
  h: size,
})

test('people walk to a meeting, type at their desks, and the walls stand still', async ({ page }) => {
  const problems = watchConsole(page)
  // The clock runs: at 15 s three agents are on their way to the meeting.
  await openDemo(page, hub, { t: 15, live: true })
  const pose = () => page.evaluate(() => window.__officemates?.agentPose('frontend') ?? null)
  const at = (name: string) => page.evaluate((n) => window.__officemates?.agentAt(n) ?? null, name)
  const before = await pose()
  expect(before?.walking).toBe(true)
  const walker = await change(page, around(await at('frontend'), 90), 260)
  const after = await pose()
  const tiles = Math.hypot((after?.x ?? 0) - (before?.x ?? 0), (after?.y ?? 0) - (before?.y ?? 0))
  const typing = await change(page, around(await at('designer'), 60), 400)
  const wall = await change(page, { x: 4, y: 4, w: 60, h: 60 }, 260)
  console.log(`walked ${tiles.toFixed(2)} tiles; change ${walker.toFixed(2)}, ${typing.toFixed(2)}, ${wall}`)
  expect(tiles).toBeGreaterThan(0.2)
  expect(walker).toBeGreaterThan(1)
  expect(typing).toBeGreaterThan(0.05)
  expect(wall).toBeLessThan(0.2)
  expect(problems).toEqual([])
})

test('somebody who arrives waits for the door to open', async ({ page }) => {
  await openDemo(page, hub, { t: 1 })
  const door = await page.evaluate(() => {
    const o = window.__officemates
    o?.setTime(1.3)
    const early = o?.agentPose('reviewer') ?? null
    o?.setTime(1.9)
    return { early, late: o?.agentPose('reviewer') ?? null }
  })
  expect(door.early).toBeNull()
  expect(door.late?.walking).toBe(true)
})

test('a name tag never jumps while it can be read', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __tags: { s: string; x: number; y: number; a: number }[] }
    w.__tags = []
    const draw = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (s: string, x: number, y: number, max?: number) {
      if (this.font.startsWith('650')) {
        const m = this.getTransform()
        const d = devicePixelRatio
        w.__tags.push({ s, x: (m.a * x + m.e) / d, y: (m.d * y + m.f) / d, a: this.globalAlpha })
      }
      return max === undefined ? draw.call(this, s, x, y) : draw.call(this, s, x, y, max)
    }
  })
  // The busiest parts of the story at 60 frames a second: arriving, walking past each other, the meeting.
  const jumps: string[] = []
  for (const [from, to] of [
    [1.6, 8],
    [13, 20],
    [33, 40],
  ] as const) {
    await openDemo(page, hub, { t: from })
    jumps.push(
      ...(await page.evaluate(
        ({ from, to }) => {
          const w = window as unknown as { __tags: { s: string; x: number; y: number; a: number }[] }
          const last = new Map<string, { x: number; y: number }>()
          const out: string[] = []
          for (let t = from; t <= to; t += 1 / 60) {
            w.__tags = []
            window.__officemates?.setTime(t)
            const now = new Map<string, { x: number; y: number }>()
            for (const tag of w.__tags) {
              const head = window.__officemates?.agentAt(tag.s)
              if (!head || tag.a < 0.4 || now.has(tag.s)) continue
              const off = { x: tag.x - head.x, y: tag.y - head.y }
              const p = last.get(tag.s)
              const d = p ? Math.hypot(off.x - p.x, off.y - p.y) : 0
              if (d > 14) out.push(`${tag.s} by ${d.toFixed(0)} px at ${t.toFixed(2)} s`)
              now.set(tag.s, off)
            }
            last.clear()
            for (const [k, v] of now) last.set(k, v)
          }
          return out
        },
        { from, to },
      )),
    )
  }
  expect(jumps).toEqual([])
})

/** What is drawn around an agent. The clock on the wall may move on at any time. */
const picture = (page: Page, name = 'alice'): Promise<string> =>
  page.evaluate((n) => {
    const canvas = document.querySelector('.scene canvas') as HTMLCanvasElement
    const at = window.__officemates?.agentAt(n) ?? { x: 0, y: 0 }
    const k = canvas.width / canvas.clientWidth
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
    return ctx.getImageData((at.x - 90) * k, (at.y - 60) * k, 180 * k, 160 * k).data.join()
  }, name)

/** How many different pictures there are within `seconds`. */
async function pictures(page: Page, seconds: number): Promise<number> {
  const seen = new Set<string>()
  for (let i = 0; i < seconds * 4; i++) {
    seen.add(await picture(page))
    await page.waitForTimeout(250)
  }
  return seen.size
}

test('with less motion asked for, everybody is at the meeting at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await openDemo(page, hub, { t: 15, live: true })
  const pose = await page.evaluate(() => window.__officemates?.agentPose('frontend') ?? null)
  expect(pose).toMatchObject({ walking: false, act: 'listen' })
})

test('with less motion asked for, the office changes only when something happens', async ({ page }) => {
  const laptop = await Device.online(hub, 'laptop')
  try {
    const alice = await laptop.agent('alice')
    laptop.status(alice.agentId, { state: 'working', activity: { kind: 'edit', label: 'src/Cart.tsx' } })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await signIn(page, hub)
    await expect(page.locator('.right-now')).toContainText('Editing Cart.tsx')
    await page.waitForTimeout(800)
    const before = await picture(page)
    expect(await pictures(page, 1.5)).toBe(1)
    laptop.status(alice.agentId, { state: 'idle' })
    await expect.poll(() => picture(page)).not.toBe(before)

    // The setting may change while the page is open.
    laptop.status(alice.agentId, { state: 'working', activity: { kind: 'edit', label: 'src/Cart.tsx' } })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    expect(await pictures(page, 1.5)).toBeGreaterThan(3)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.waitForTimeout(800)
    expect(await pictures(page, 1.5)).toBe(1)
  } finally {
    await laptop.stop()
  }
})
