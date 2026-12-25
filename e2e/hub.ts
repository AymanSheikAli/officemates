/// <reference lib="dom" />
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { type HubHandle, startHub } from '../src/hub'
import { silentLogger } from '../src/shared/log'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const OUT = join(ROOT, 'e2e', 'output')
export const SHOTS = join(OUT, 'shots')

export interface UiHub {
  handle: HubHandle
  url: string
  /** A fresh one-time sign-in link on the hub's 127.0.0.1 address. Each link signs in one page, once. */
  loginUrl(): string
  close(): Promise<void>
}

/** A one-time sign-in link for `handle`, on its 127.0.0.1 address. */
export function freshLoginUrl(handle: HubHandle): string {
  return `${handle.url}/login#t=${encodeURIComponent(handle.createLoginLink().token)}`
}

/** A real hub on a free port serving the built UI (with its CSP), in a throwaway data dir. */
export async function startUiHub(opts: { demo?: boolean } = {}): Promise<UiHub> {
  const dataDir = mkdtempSync(join(tmpdir(), 'om-e2e-'))
  const handle = await startHub({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    webDir: join(ROOT, 'dist', 'web'),
    logger: silentLogger,
    ...(opts.demo ? { demo: true } : {}),
  })
  return {
    handle,
    url: handle.url,
    loginUrl: () => freshLoginUrl(handle),
    async close() {
      await handle.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/** Collects console errors, page errors and CSP violations so a test can assert there were none. */
export function watchConsole(page: Page): string[] {
  const problems: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`)
  })
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  return problems
}

export async function waitReady(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__officemates?.ready?.() === true, null, { timeout: 15_000 })
}

/** Opens a fresh sign-in link and signs in with the button, as a person does. */
export async function signIn(page: Page, hub: { loginUrl(): string }): Promise<void> {
  await page.goto(hub.loginUrl())
  await page.getByRole('button', { name: 'Sign in' }).click()
  await waitReady(page)
}

export interface DemoOptions {
  /** Seconds into the story. */
  t?: number
  scenario?: 'story' | 'crowd'
  theme?: 'day' | 'night'
  /** Lets the clock run. Otherwise it stands still, and a test moves it with `setTime`. */
  live?: boolean
  /** The page to open: what follows "#" in the address. */
  at?: string
}

/** Opens the simulated office. It needs no agents, and what happens in it depends only on the clock. */
export async function openDemo(page: Page, hub: UiHub, opts: DemoOptions = {}): Promise<void> {
  const query = new URLSearchParams({
    fixture: opts.scenario === 'crowd' ? 'crowd' : '1',
    t: String(opts.t ?? 24),
    theme: opts.theme ?? 'day',
    ...(opts.live ? {} : { paused: '1' }),
  })
  await page.goto(`${hub.url}/?${query}#${opts.at ?? '/'}`)
  await waitReady(page)
}

/** Moves the clock of the simulated office on to `t` seconds. */
export const setTime = (page: Page, t: number): Promise<void> =>
  page.evaluate((to) => window.__officemates?.setTime(to), t)

/** What the page sent to the simulated hub so far. */
export const sent = (page: Page): Promise<Record<string, unknown>[]> =>
  page.evaluate(() => (window.__officemates?.sent() ?? []) as Record<string, unknown>[])

/** Drawing the office stays cheap: the middle one of 30 frames, so a moment the computer was busy does not count. */
export async function expectSmooth(page: Page): Promise<void> {
  const ms = await page.evaluate(() => {
    const office = window.__officemates
    if (!office) return Number.POSITIVE_INFINITY
    const took = Array.from({ length: 30 }, () => {
      const start = performance.now()
      office.setTime(office.now() + 0.05)
      return performance.now() - start
    })
    return took.sort((a, b) => a - b)[15] ?? Number.POSITIVE_INFINITY
  })
  expect(ms, 'ms to draw one frame').toBeLessThan(40)
}

declare global {
  interface Window {
    __officemates?: {
      mode: 'live' | 'fixture'
      setTime(t: number): void
      now(): number
      pause(paused: boolean): void
      agentAt(name: string): { x: number; y: number } | null
      agentPose(name: string): { x: number; y: number; act: string; walking: boolean } | null
      sent(): unknown[]
      frameMs(): number
      ready(): boolean
      layout(): { pods: string[]; rooms: number; W: number; D: number; meetingsInRooms: number }
    }
  }
}
