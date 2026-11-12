/// <reference lib="dom" />
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { OUT, SHOTS, startUiHub, type UiHub, waitReady, watchConsole } from './hub'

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

/** Mean absolute RGB difference per pixel between two grabs of the same canvas region (0..255). */
async function regionDiff(
  page: import('@playwright/test').Page,
  region: Region,
  waitMs: number,
): Promise<number> {
  return page.evaluate(
    async ({ region, waitMs }) => {
      const canvas = document.getElementById('stage') as HTMLCanvasElement
      const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
      const k = canvas.width / canvas.clientWidth
      const grab = () =>
        ctx.getImageData(
          Math.round(region.x * k),
          Math.round(region.y * k),
          Math.round(region.w * k),
          Math.round(region.h * k),
        ).data
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)))
      await frame()
      const a = grab()
      await new Promise((r) => setTimeout(r, waitMs))
      await frame()
      const b = grab()
      let sum = 0
      for (let i = 0; i < a.length; i += 4)
        sum +=
          Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
          Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
          Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0))
      return sum / (a.length / 4) / 3
    },
    { region, waitMs },
  )
}

test('MOTION CHECK: characters really walk between desk and meeting room (live frames)', async ({ page }) => {
  const problems = watchConsole(page)
  // Not paused: the scene clock runs in real time from t=15, while three agents walk to the meeting.
  await page.goto(`${hub.url}/?fixture=1&t=15&theme=day&panel=0`)
  await waitReady(page)
  const fps = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let n = 0
        const t0 = performance.now()
        const tick = () => {
          n++
          if (performance.now() - t0 < 1000) requestAnimationFrame(tick)
          else resolve((n * 1000) / (performance.now() - t0))
        }
        requestAnimationFrame(tick)
      }),
  )
  console.log(`render loop: ${fps.toFixed(1)} fps`)
  expect(fps).toBeGreaterThan(20)
  const a = await page.evaluate(() => window.__officemates?.agentPose('frontend'))
  const sa = await page.evaluate(() => window.__officemates?.agentAt('frontend'))
  expect(a?.walking).toBe(true)
  expect(sa).toBeTruthy()
  const moving = await regionDiff(page, { x: (sa?.x ?? 0) - 70, y: (sa?.y ?? 0) - 70, w: 140, h: 150 }, 260)
  const b = await page.evaluate(() => window.__officemates?.agentPose('frontend'))
  const dist = Math.hypot((b?.x ?? 0) - (a?.x ?? 0), (b?.y ?? 0) - (a?.y ?? 0))
  // A static patch of backdrop outside the office barely changes; the walker's patch does.
  const still = await regionDiff(page, { x: 6, y: 120, w: 60, h: 60 }, 260)
  console.log(
    `walker moved ${dist.toFixed(2)} tiles, region diff ${moving.toFixed(2)} vs backdrop ${still.toFixed(3)}`,
  )
  expect(dist).toBeGreaterThan(0.2)
  expect(moving).toBeGreaterThan(2)
  expect(still).toBeLessThan(0.2)
  // Seated agents keep living too: typing hands, breathing, the screen scrolling.
  const d = await page.evaluate(() => window.__officemates?.agentAt('designer'))
  const typing = await regionDiff(page, { x: (d?.x ?? 0) - 50, y: (d?.y ?? 0) - 30, w: 100, h: 90 }, 400)
  console.log(`seated typing diff ${typing.toFixed(2)}`)
  expect(typing).toBeGreaterThan(0.1)
  expect(problems).toEqual([])
})

test('MOTION CHECK: deterministic frames show the gait, the hop and the door', async ({ page }) => {
  await page.goto(`${hub.url}/?fixture=1&t=15&theme=day&paused=1&panel=0`)
  await waitReady(page)
  const at = await page.evaluate(() => window.__officemates?.agentAt('frontend'))
  const region = { x: (at?.x ?? 0) - 90, y: (at?.y ?? 0) - 80, w: 180, h: 170 }
  const series: { t: number; x: number; y: number; act: string }[] = []
  let total = 0
  for (const t of [15, 15.1, 15.2, 15.3, 15.4]) {
    const diff = await page.evaluate(
      ({ t, region }) => {
        const o = window.__officemates
        const canvas = document.getElementById('stage') as HTMLCanvasElement
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
        const k = canvas.width / canvas.clientWidth
        const grab = () =>
          ctx.getImageData(
            Math.round(region.x * k),
            Math.round(region.y * k),
            Math.round(region.w * k),
            Math.round(region.h * k),
          ).data
        const before = grab()
        o?.setTime(t)
        const after = grab()
        let sum = 0
        for (let i = 0; i < before.length; i += 4) sum += Math.abs((before[i] ?? 0) - (after[i] ?? 0))
        return sum / (before.length / 4)
      },
      { t, region },
    )
    const pose = await page.evaluate(() => window.__officemates?.agentPose('frontend'))
    series.push({ t, x: pose?.x ?? 0, y: pose?.y ?? 0, act: pose?.act ?? '' })
    if (t > 15) total += diff
  }
  console.log('frontend', series.map((s) => `${s.t}:${s.act}(${s.x.toFixed(2)},${s.y.toFixed(2)})`).join(' '))
  for (let i = 1; i < series.length; i++) {
    const p = series[i - 1]
    const q = series[i]
    if (!p || !q) continue
    const step = Math.hypot(q.x - p.x, q.y - p.y)
    expect(step).toBeGreaterThan(0.05)
    expect(step).toBeLessThan(0.45)
  }
  expect(total).toBeGreaterThan(4)
  // the door slides open before the reviewer steps in
  await page.goto(`${hub.url}/?fixture=1&t=1.0&theme=day&paused=1&panel=0`)
  await waitReady(page)
  const door = await page.evaluate(() => {
    const o = window.__officemates
    o?.setTime(1.3)
    const early = o?.agentPose('reviewer')
    o?.setTime(1.9)
    const late = o?.agentPose('reviewer')
    return { early, late }
  })
  expect(door.early).toBeNull()
  expect(door.late?.walking).toBe(true)
})

test('LABELS: name tags glide with their agents and never jump between frames', async ({ page }) => {
  // Records where every agent's name is drawn (the name tag's text) relative to its head, frame by frame
  // at 60 fps through the busiest stretches of the story: people walking past each other, the meeting
  // with its bubbles, the approval card, walking back and leaving.
  const NAMES = ['frontend', 'backend', 'reviewer', 'designer', 'db-migrator']
  await page.addInitScript((names: string[]) => {
    const w = window as unknown as { __ft: { s: string; x: number; y: number; f: string }[] }
    w.__ft = []
    const orig = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (s: string, x: number, y: number, mw?: number) {
      if (names.includes(s)) {
        const m = this.getTransform()
        const d = window.devicePixelRatio || 1
        w.__ft.push({ s, x: (m.a * x + m.c * y + m.e) / d, y: (m.b * x + m.d * y + m.f) / d, f: this.font })
      }
      return mw === undefined ? orig.call(this, s, x, y) : orig.call(this, s, x, y, mw)
    }
  }, NAMES)
  let worst = { d: 0, t: 0, name: '' }
  let jumps = 0
  for (const [t0, t1] of [
    [1.6, 9.6],
    [12.8, 32.8],
    [34, 48],
  ] as const) {
    await page.goto(`${hub.url}/?fixture=1&t=${t0}&theme=day&paused=1&panel=0`)
    await waitReady(page)
    await page.waitForTimeout(250)
    const res = await page.evaluate(
      ({ t0, t1, names }) => {
        const w = window as unknown as { __ft: { s: string; x: number; y: number; f: string }[] }
        const prev = new Map<string, [number, number]>()
        let worst = { d: 0, t: 0, name: '' }
        let jumps = 0
        for (let t = t0; t <= t1; t += 1 / 60) {
          w.__ft = []
          window.__officemates?.setTime(t)
          const seen = new Set<string>()
          for (const ft of w.__ft) {
            // tag names only (bubbles pop with a scale animation by design)
            if (!ft.f.startsWith('760') || seen.has(ft.s)) continue
            seen.add(ft.s)
            const head = window.__officemates?.agentAt(ft.s)
            if (!head) continue
            const off: [number, number] = [ft.x - head.x, ft.y - head.y]
            const p = prev.get(ft.s)
            if (p) {
              const d = Math.hypot(off[0] - p[0], off[1] - p[1])
              if (d > 12) jumps++
              if (d > worst.d) worst = { d, t, name: ft.s }
            }
            prev.set(ft.s, off)
          }
          for (const n of names) if (!seen.has(n)) prev.delete(n)
        }
        return { worst, jumps }
      },
      { t0, t1, names: NAMES },
    )
    jumps += res.jumps
    if (res.worst.d > worst.d) worst = res.worst
  }
  console.log(
    `tag offsets: ${jumps} frame steps over 12 px, largest ${worst.d.toFixed(1)} px (${worst.name} at ${worst.t.toFixed(2)} s)`,
  )
  expect(worst.d).toBeLessThan(24)
  expect(jumps).toBeLessThan(40)
})

test('records office.mp4: the door, a direct message, the meeting and an approval, frame by frame', async ({
  browser,
}) => {
  test.setTimeout(1_200_000)
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const problems = watchConsole(page)
  const fps = 30
  const ffmpeg = existsSync('/usr/local/bin/ffmpeg') ? '/usr/local/bin/ffmpeg' : 'ffmpeg'
  test.skip(spawnSync(ffmpeg, ['-version']).error !== undefined, 'ffmpeg is not installed')
  // Two takes cross-faded: someone arriving through the door while a direct message flies, then the meeting
  // call (stand up, walk, sit), a migration that needs approval (Allow clicked on camera) and the talk.
  const takes = [
    { name: 'a', start: 0.9, end: 10.2, click: null as number | null },
    { name: 'b', start: 12.7, end: 28.6, click: 23.4 as number | null },
  ]
  const clips: string[] = []
  let clicked = false
  for (const take of takes) {
    const frames = join(OUT, `frames-${take.name}`)
    rmSync(frames, { recursive: true, force: true })
    mkdirSync(frames, { recursive: true })
    await page.goto(`${hub.url}/?fixture=1&t=${take.start}&theme=day&paused=1&panel=0`)
    await waitReady(page)
    await page.waitForTimeout(300)
    const n = Math.round((take.end - take.start) * fps)
    for (let i = 0; i <= n; i++) {
      const t = take.start + i / fps
      await page.evaluate((t) => window.__officemates?.setTime(t), t)
      if (take.click !== null && !clicked && t >= take.click) {
        await page
          .locator('.card-layer .ocard')
          .getByRole('button', { name: /^Allow/ })
          .click()
        clicked = true
        await page.evaluate((t) => window.__officemates?.setTime(t), t)
      }
      await page.screenshot({
        path: join(frames, `${String(i).padStart(5, '0')}.jpg`),
        type: 'jpeg',
        quality: 92,
      })
    }
    const clip = join(OUT, `take-${take.name}.mp4`)
    execFileSync(ffmpeg, [
      '-y',
      '-loglevel',
      'error',
      '-framerate',
      String(fps),
      '-i',
      join(frames, '%05d.jpg'),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '18',
      '-preset',
      'medium',
      clip,
    ])
    clips.push(clip)
    rmSync(frames, { recursive: true, force: true })
  }
  expect(clicked).toBe(true)
  const mp4 = join(OUT, 'office.mp4')
  const lenA = (takes[0]?.end ?? 0) - (takes[0]?.start ?? 0)
  execFileSync(ffmpeg, [
    '-y',
    '-loglevel',
    'error',
    '-i',
    clips[0] as string,
    '-i',
    clips[1] as string,
    '-filter_complex',
    `[0][1]xfade=transition=fade:duration=0.5:offset=${(lenA - 0.5).toFixed(2)},format=yuv420p`,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-color_range',
    'tv',
    '-crf',
    '20',
    '-preset',
    'medium',
    '-movflags',
    '+faststart',
    mp4,
  ])
  for (const c of clips) rmSync(c, { force: true })
  expect(statSync(mp4).size).toBeGreaterThan(200_000)
  await page.evaluate((t) => window.__officemates?.setTime(t), 29.2)
  await page.screenshot({ path: join(SHOTS, 'video-last-frame.png') })
  await ctx.close()
  expect(problems).toEqual([])
})
