import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { joinHub } from '../../src/cli/join'
import { pidAlive } from '../../src/cli/lock'
import type { InstallPlan } from '../../src/cli/self'
import {
  applyClaudeSetup,
  planClaudeSetup,
  type RunClaude,
  uninstallClaude,
} from '../../src/cli/setup-claude'
import { type HubHandle, startHub } from '../../src/hub'
import { loadMachineConfig } from '../../src/shared/config'
import { silentLogger } from '../../src/shared/log'
import { cleanEnv, ROOT, runCli } from './helpers'

// Regression tests for the correctness review of the CLI: join --force, hub-assigned machine names and the
// setup / uninstall round trip.

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

function temp(prefix = 'om-rf-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

async function hub(): Promise<HubHandle> {
  const dataDir = temp('om-hubdata-')
  const h = await startHub({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    logger: silentLogger,
    webDir: join(dataDir, 'none'),
  })
  cleanups.push(() => h.close())
  return h
}

const FIXTURE = join(ROOT, 'test/mcp/fixtures/fake-officemates.mjs')

function runs(log: string): { pid: number; kind: string }[] {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { pid: number; kind: string })
    .filter((r) => r.kind === 'run')
}

describe('finding: join --force keeps the old daemon', () => {
  it('restarts the daemon so it runs with the new identity', async () => {
    const h = await hub()
    const home = temp('om-home-')
    const log = join(home, 'fake.log')
    cleanups.push(() => {
      for (const r of runs(log)) if (pidAlive(r.pid)) process.kill(r.pid, 'SIGTERM')
    })
    const env = cleanEnv({
      OFFICEMATES_HOME: home,
      OFFICEMATES_SELF: JSON.stringify([process.execPath, FIXTURE]),
      FAKE_OM_LOG: log,
      OFFICEMATES_CLAUDE_BIN: '/nonexistent/claude',
      OFFICEMATES_CODEX_BIN: '/nonexistent/codex',
    })
    const first = await runCli(
      ['join', h.url, h.createInvite({ autoApprove: true }).display, '--no-setup', '--no-wait'],
      { env },
    )
    expect(first.code, first.stderr).toBe(0)
    expect(first.stdout).toMatch(/Daemon:\s+started/)
    const before = runs(log)
    expect(before).toHaveLength(1)
    const oldDevice = loadMachineConfig(join(home, 'config.json')).deviceId
    const again = await runCli(
      ['join', h.url, h.createInvite({ autoApprove: true }).display, '--no-setup', '--no-wait', '--force'],
      { env },
    )
    expect(again.code, again.stderr).toBe(0)
    expect(loadMachineConfig(join(home, 'config.json')).deviceId).not.toBe(oldDevice)
    expect(again.stdout).not.toMatch(/Daemon:\s+running/)
    const after = runs(log)
    expect(after).toHaveLength(2)
    expect(pidAlive(before[0]?.pid ?? -1)).toBe(false)
    expect(pidAlive(after[1]?.pid ?? -1)).toBe(true)
  })
})

describe('finding: join keeps the requested machine name', () => {
  it('saves the name the hub assigned', async () => {
    const h = await hub()
    const one = await joinHub({
      home: temp(),
      hubUrl: h.url,
      code: h.createInvite({ autoApprove: true }).display,
      name: 'mac',
    })
    expect(one.config.name).toBe('mac')
    const two = await joinHub({
      home: temp(),
      hubUrl: h.url,
      code: h.createInvite({ autoApprove: true }).display,
      name: 'mac',
    })
    expect(two.config.name).toBe('mac-2')
  })
})

describe('finding: setup then uninstall with empty containers', () => {
  const plan: InstallPlan = {
    node: '/opt/node/bin/node',
    bundled: true,
    cliScript: '/opt/officemates/dist/cli.mjs',
    hookScript: '/opt/officemates/dist/hook.mjs',
    cli: { command: '/opt/node/bin/node', args: ['/opt/officemates/dist/cli.mjs'] },
    mcp: { command: '/opt/node/bin/node', args: ['/opt/officemates/dist/cli.mjs', 'mcp'] },
    hook: (event) => ({ command: '/opt/node/bin/node', args: ['/opt/officemates/dist/hook.mjs', event] }),
  }
  const ok: RunClaude = async () => ({ code: 0, stdout: '', stderr: '' })
  const env = (configDir: string) =>
    ({ ...process.env, CLAUDE_CONFIG_DIR: configDir, OFFICEMATES_HOME: undefined }) as NodeJS.ProcessEnv

  for (const original of [
    '{"model":"opus","permissions":{"allow":["Bash(ls)"],"deny":[]}}\n',
    '{\n  "permissions": {\n    "allow": [],\n    "deny": []\n  }\n}\n',
    '{"hooks":{}}',
    '{"hooks":{"Stop":[]},"permissions":{}}',
  ]) {
    it(`restores ${original.trim()} exactly`, async () => {
      const home = temp()
      const configDir = temp('om-claude-')
      const path = join(configDir, 'settings.json')
      writeFileSync(path, original)
      await applyClaudeSetup(planClaudeSetup({ plan, home, env: env(configDir) }), home, ok)
      expect(readFileSync(path, 'utf8')).not.toBe(original)
      const un = await uninstallClaude(home, ok, env(configDir))
      expect(un.hadManifest).toBe(true)
      expect(readFileSync(path, 'utf8')).toBe(original)
    })
  }

  it('keeps empty containers the user had while removing ours after other edits', async () => {
    const home = temp()
    const configDir = temp('om-claude-')
    const path = join(configDir, 'settings.json')
    writeFileSync(path, '{"permissions":{"allow":["Bash(ls)"],"deny":[]},"hooks":{}}')
    await applyClaudeSetup(planClaudeSetup({ plan, home, env: env(configDir) }), home, ok)
    const edited = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    edited.theme = 'dark'
    writeFileSync(path, JSON.stringify(edited))
    await uninstallClaude(home, ok, env(configDir))
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      permissions: { allow: ['Bash(ls)'], deny: [] },
      hooks: {},
      theme: 'dark',
    })
  })
})

describe('finding: the audit chain cannot see truncation (CLI)', () => {
  it('officemates hub audit verifies the log and prints its newest row', async () => {
    const dataDir = temp('om-hubdata-')
    const h = await startHub({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      logger: silentLogger,
      webDir: join(dataDir, 'x'),
    })
    h.createInvite()
    await h.close()
    const res = await runCli(['hub', 'audit', '--data-dir', dataDir], { env: cleanEnv() })
    expect(res.code, res.stderr).toBe(0)
    expect(res.stdout).toMatch(/Audit log intact: \d+ rows verified/)
    expect(res.stdout).toMatch(/Newest row: seq \d+ {2}hash [0-9a-f]{64}/)
  })
})
