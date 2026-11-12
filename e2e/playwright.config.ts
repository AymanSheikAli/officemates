import { defineConfig } from '@playwright/test'

// UI end-to-end tests. They build the web UI once, then serve dist/web from a real in-process hub (so the
// hub's CSP applies) and drive it in system Chrome.
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  // Playwright empties its outputDir on every run: keep it to a subfolder so the shots, the video and any
  // review material next to them in e2e/output survive.
  outputDir: 'output/test-results',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    trace: 'retain-on-failure',
  },
})
