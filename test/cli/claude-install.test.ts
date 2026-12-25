import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeInstall, isConnected } from '../../src/cli/claude-install'
import type { RunClaude } from '../../src/cli/claude-mcp'
import { installPlan, stableNode } from '../../src/cli/self'
import { applyClaudeSetup, planClaudeSetup } from '../../src/cli/setup-claude'
import { cleanEnv } from './helpers'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function temp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'om-ci-')))
  dirs.push(d)
  return d
}

/** A user whose Claude Code settings live in a temp HOME, with Officemates installed in `version`'s folder. */
function user(version = 'one') {
  const root = temp()
  const home = join(root, '.officemates')
  const envFor = (v: string) => cleanEnv({ HOME: root, OFFICEMATES_CLI_PATH: join(root, v, 'dist/cli.mjs') })
  const calls: string[][] = []
  const claude: RunClaude = async (args) => {
    calls.push(args)
    return { code: 0, stdout: '', stderr: '' }
  }
  const setup = (v = version) => {
    const env = envFor(v)
    return applyClaudeSetup(planClaudeSetup({ plan: installPlan(env), home, env }), home, claude)
  }
  mkdirSync(join(root, '.claude'))
  return { root, home, settings: join(root, '.claude', 'settings.json'), envFor, setup, calls }
}

describe('is Claude Code connected', () => {
  it('knows a setup, and one that starts another install of Officemates', async () => {
    const u = user()
    expect(isConnected(claudeInstall(u.home, u.envFor('one')))).toBe(false)
    await u.setup()
    expect(claudeInstall(u.home, u.envFor('one'))).toEqual({
      settings: true,
      mcpServer: 'ours',
      current: true,
    })
    expect(claudeInstall(u.home, u.envFor('two')).current).toBe(false)
    await u.setup('two')
    expect(claudeInstall(u.home, u.envFor('two')).current).toBe(true)
  })

  it('notices hooks that were removed from the settings', async () => {
    const u = user()
    await u.setup()
    const settings = JSON.parse(readFileSync(u.settings, 'utf8'))
    delete settings.hooks.Stop
    writeFileSync(u.settings, JSON.stringify(settings))
    expect(claudeInstall(u.home, u.envFor('one')).current).toBe(false)
  })

  it('notices that the MCP server is gone, and setting up again registers it again', async () => {
    const u = user()
    await u.setup()
    writeFileSync(join(u.root, '.claude.json'), JSON.stringify({ mcpServers: { other: {} } }))
    expect(claudeInstall(u.home, u.envFor('one'))).toMatchObject({ mcpServer: 'none', current: false })
    u.calls.length = 0
    await u.setup()
    expect(u.calls.map((c) => c.slice(0, 2))).toEqual([['mcp', 'add']])
  })

  it('finds the plugin and its version, unless it is switched off', () => {
    const u = user()
    mkdirSync(join(u.root, '.claude', 'plugins'))
    writeFileSync(
      join(u.root, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'officemates@officemates': [{ version: '0.1.0' }] } }),
    )
    const enabled = (value: boolean) =>
      writeFileSync(u.settings, JSON.stringify({ enabledPlugins: { 'officemates@officemates': value } }))
    enabled(true)
    expect(claudeInstall(u.home, u.envFor('one')).plugin).toEqual({ version: '0.1.0' })
    enabled(false)
    expect(claudeInstall(u.home, u.envFor('one')).plugin).toBeUndefined()
  })
})

describe('the Node written into settings', () => {
  it('is the link that survives an update, when it leads to the Node that runs', () => {
    const dir = temp()
    mkdirSync(join(dir, 'Cellar'))
    for (const v of ['22', '24']) writeFileSync(join(dir, 'Cellar', v), '')
    const link = join(dir, 'node')
    symlinkSync(join(dir, 'Cellar', '22'), link)
    expect(stableNode(join(dir, 'Cellar', '22'), [join(dir, 'missing'), link])).toBe(link)
    expect(stableNode(join(dir, 'Cellar', '24'), [link])).toBe(join(dir, 'Cellar', '24'))
  })
})
