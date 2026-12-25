// Draws the pictures of the README from the simulated office: the animation, and stills by day and by night.
// The clock of that office stands still between two pictures, so every run gives the same ones.
//   npm run build && node scripts/pictures.mjs [still|film]
// Needs an installed Chrome, and ffmpeg for the animation.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { preview } from 'vite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'docs/assets')
const only = process.argv[2]
mkdirSync(out, { recursive: true })

const server = await preview({
  root: join(root, 'web'),
  preview: { port: 0, host: '127.0.0.1' },
  logLevel: 'warn',
})
const base = server.resolvedUrls?.local[0]
const browser = await chromium.launch({ channel: 'chrome' })

/** Opens the simulated office `t` seconds into its story. */
async function office({ t, theme = 'day', at = '/', width = 1240, height = 760, scale = 2, touch = false }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: scale,
    hasTouch: touch,
    isMobile: touch,
  })
  const page = await context.newPage()
  await page.goto(`${base}?fixture=1&paused=1&t=${t}&theme=${theme}#${at}`)
  await page.waitForFunction(() => window.__officemates?.ready() === true)
  await page.evaluate(() => document.fonts.ready)
  // The buttons of an approval can be used a moment after it appears.
  await page.waitForTimeout(1000)
  return page
}

/** A dialog in the middle can start halfway through a pixel. A line of the page behind it would show there. */
function ontoWholePixels(el) {
  const { x, y, width, height } = el.getBoundingClientRect()
  el.style.margin = `${Math.round(y)}px 0 0 ${Math.round(x)}px`
  el.style.width = `${Math.ceil(width)}px`
  el.style.height = `${Math.ceil(height)}px`
}

/**
 * WebP is a third of the size of PNG here, and Chrome writes it, so no other tool is needed. What lies behind
 * the round corners of a dialog is left out.
 */
async function save(page, name, target = page) {
  if (target !== page) await target.evaluate(ontoWholePixels)
  const png = await target.screenshot({ animations: 'disabled' })
  const radius =
    target === page ? 0 : await target.evaluate((el) => Number.parseFloat(getComputedStyle(el).borderRadius))
  const webp = await page.evaluate(
    async ({ data, radius }) => {
      const img = new Image()
      img.src = `data:image/png;base64,${data}`
      await img.decode()
      const canvas = new OffscreenCanvas(img.width, img.height)
      const ctx = canvas.getContext('2d')
      ctx.roundRect(0, 0, img.width, img.height, radius * devicePixelRatio)
      ctx.clip()
      ctx.drawImage(img, 0, 0)
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 })
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let text = ''
      for (let i = 0; i < bytes.length; i += 0x8000)
        text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(text)
    },
    { data: png.toString('base64'), radius },
  )
  const file = join(out, `${name}.webp`)
  writeFileSync(file, Buffer.from(webp, 'base64'))
  console.log(`${name}.webp ${Math.round((webp.length * 3) / 4 / 1024)} KB`)
}

async function stills() {
  for (const theme of ['day', 'night']) {
    const page = await office({ t: 24, theme })
    await save(page, `office-${theme}`)
    await page.context().close()
  }
  const connect = await office({ t: 3 })
  await connect.getByRole('button', { name: 'Connect an AI' }).click()
  const dialog = connect.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Claude Code' }).first().click()
  await connect.waitForTimeout(600)
  await save(connect, 'connect', dialog)
  await connect.context().close()
  const phone = await office({ t: 24, width: 390, height: 800, touch: true, theme: 'night' })
  await save(phone, 'phone')
  await phone.context().close()
}

/** Frames a second, and pixels per CSS pixel. */
const FPS = 10
const DENSITY = 1.5

async function film() {
  const page = await office({ t: 0.2, scale: DENSITY })
  const { width, height } = page.viewportSize()
  const ffmpeg = spawn(
    'ffmpeg',
    [
      ...['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-'],
      ...[
        '-filter_complex',
        '[0]split[a][b];[a]palettegen=max_colors=192:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
      ],
      join(out, 'office.gif'),
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] },
  )
  let t = 0.2
  let frames = 0
  /** Lets `seconds` of the story pass, `speed` times as fast. `during` runs before each frame. */
  const pass = async (seconds, speed = 1, during = async () => {}) => {
    const count = Math.round((seconds * FPS) / speed)
    for (let i = 0; i < count; i++) {
      t += speed / FPS
      await during(i, count)
      await page.evaluate((to) => window.__officemates.setTime(to), t)
      const frame = await page.screenshot({ type: 'png' })
      if (!ffmpeg.stdin.write(frame)) await once(ffmpeg.stdin, 'drain')
      frames++
    }
  }
  const type = (text) => async (i, count) => {
    const upTo = (n) => Math.round((text.length * n) / count)
    await page.keyboard.type(text.slice(upTo(i), upTo(i + 1)))
  }
  await pass(1.2)
  await page.getByRole('textbox').first().click()
  await pass(0.5, 1, type('@ba'))
  await pass(0.5)
  await page.keyboard.press('Enter')
  await pass(0.5, 1, type('@db'))
  await pass(0.4)
  await page.keyboard.press('Enter')
  await pass(2, 1, type('where are we with the orders API?'))
  await pass(0.4)
  await page.keyboard.press('Enter')
  await pass(8)
  await pass(7.4, 2)
  await pass(2.6)
  await page.getByRole('button', { name: 'Allow once' }).click()
  await pass(3.5)
  ffmpeg.stdin.end()
  await once(ffmpeg, 'close')
  console.log(`office.gif ${width * DENSITY}x${height * DENSITY}, ${frames} frames, ${frames / FPS} s`)
  await page.context().close()
}

try {
  if (only !== 'film') await stills()
  if (only !== 'still') await film()
} finally {
  await browser.close()
  await server.close()
}
