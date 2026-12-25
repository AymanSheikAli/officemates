import { defineConfig } from '@playwright/test'

// Browser tests. They build the page once, then a real hub serves it (so its security headers apply).
// Every worker starts its own hub on a free port, so the tests run side by side.
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  // Playwright empties this folder on every run; pictures next to it stay.
  outputDir: 'output/test-results',
  globalSetup: './global-setup.ts',
  fullyParallel: true,
  workers: 2,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    // On a developer's machine the installed Chrome; in CI the Chromium that Playwright installs.
    channel: process.env.CI ? undefined : 'chrome',
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
})
