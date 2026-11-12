/// <reference lib="dom" />
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { type HubHandle, startHub } from '../src/hub'
import { silentLogger } from '../src/shared/log'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const OUT = join(ROOT, 'e2e', 'output')
export const SHOTS = join(OUT, 'shots')

export interface UiHub {
  handle: HubHandle
  url: string
  adminToken: string
  close(): Promise<void>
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
  const adminToken = handle.adminToken
  if (!adminToken) throw new Error('hub did not create an admin token')
  return {
    handle,
    url: handle.url,
    adminToken,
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
