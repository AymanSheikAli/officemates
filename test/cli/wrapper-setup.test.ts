import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ALLOW_RULE, DENY_HOOK_RULE } from '../../src/cli/claude-hooks'
import type { InstallPlan } from '../../src/cli/self'
import {
  applyClaudeSetup,
  describeClaudeSetup,
  planClaudeSetup,
  type RunClaude,
  readManifest,
  uninstallClaude,
} from '../../src/cli/setup-claude'
import {
  applyCodexSetup,
  CODEX_BLOCK_BEGIN,
  describeCodexSetup,
  hasForeignServerTable,
  planCodexSetup,
  shellQuote,
  stripCodexBlock,
  uninstallCodex,
} from '../../src/cli/setup-codex'
import { cleanEnv, runCli, writeFakeClaude } from './helpers'

const dirs: string[] = []
function temp(prefix = 'om-cli-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const plan: InstallPlan = {
  node: '/opt/node/bin/node',
  bundled: true,
  cliScript: '/opt/officemates/dist/cli.mjs',
  hookScript: '/opt/officemates/dist/hook.mjs',
  cli: { command: '/opt/node/bin/node', args: ['/opt/officemates/dist/cli.mjs'] },
  mcp: { command: '/opt/node/bin/node', args: ['/opt/officemates/dist/cli.mjs', 'mcp'] },
  hook: (event) => ({ command: '/opt/node/bin/node', args: ['/opt/officemates/dist/hook.mjs', event] }),
}

function fakeRunClaude(): { run: RunClaude; calls: string[][]; fail?: boolean } {
  const calls: string[][] = []
  return {
    calls,
    run: async (args) => {
      calls.push(args)
      return { code: 0, stdout: '', stderr: '' }
    },
  }
}

describe('officemates claude (per-run wrapper)', () => {
  it('starts claude with generated settings and mcp config, forwards args and the exit code', async () => {
    const home = temp()
    const bin = temp('om-bin-')
    const fake = writeFakeClaude(bin)
    const log = join(bin, 'log.jsonl')
    const userSettings = join(bin, 'mine.json')
    writeFileSync(userSettings, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] } }))
    const res = await runCli(['claude', '--settings', userSettings, '-p', 'say hi', '--model', 'haiku'], {
      env: cleanEnv({
        OFFICEMATES_HOME: home,
        OFFICEMATES_CLAUDE_BIN: fake,
        FAKE_CLAUDE_LOG: log,
        FAKE_CLAUDE_EXIT: '7',
      }),
    })
    expect(res.code).toBe(7)
    expect(res.stderr).toMatch(/not joined/)
    const rec = JSON.parse(readFileSync(log, 'utf8').trim()) as {
      args: string[]
      files: {
        settings: Record<string, unknown>
        'mcp-config': {
          mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>
        }
      }
    }
    expect(rec.args[0]).toMatch(/^--settings=.*settings\.json$/)
    expect(rec.args[1]).toMatch(/^--mcp-config=.*mcp\.json$/)
    expect(rec.args.slice(2)).toEqual(['-p', 'say hi', '--model', 'haiku'])
    const settings = rec.files.settings as {
      model: string
      hooks: Record<string, unknown>
      permissions: { allow: string[]; deny: string[] }
    }
    expect(settings.model).toBe('opus')
    expect(settings.permissions.allow).toEqual(['Bash(ls)', ALLOW_RULE])
    expect(settings.permissions.deny).toEqual([DENY_HOOK_RULE])
    expect(Object.keys(settings.hooks)).toContain('PreToolUse')
    const server = rec.files['mcp-config'].mcpServers.officemates
    expect(server?.args.at(-1)).toBe('mcp')
    expect(server?.env).toEqual({ OFFICEMATES_HOME: home })
    // Per-run files are removed after claude exits.
    expect(readdirSync(join(home, 'run', 'claude'))).toEqual([])
  })

  it('explains a missing claude binary', async () => {
    const res = await runCli(['claude'], {
      env: cleanEnv({
        OFFICEMATES_HOME: temp(),
        OFFICEMATES_CLAUDE_BIN: '/nonexistent/claude',
        PATH: '/usr/bin:/bin',
      }),
    })
    expect(res.code).toBe(127)
  })
})

describe('setup claude / uninstall claude', () => {
  function env(configDir: string) {
    return { ...process.env, CLAUDE_CONFIG_DIR: configDir, OFFICEMATES_HOME: undefined } as NodeJS.ProcessEnv
  }

  it('round-trips an existing settings file byte for byte', async () => {
    const home = temp()
    const configDir = temp('om-claude-')
    const original =
      '{\n    "model": "opus",\n    "permissions": { "allow": ["Bash(npm test)"] },\n    "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ] }\n}\n'
    writeFileSync(join(configDir, 'settings.json'), original)
    const fake = fakeRunClaude()
    const p = planClaudeSetup({ plan, home, env: env(configDir) })
    expect(describeClaudeSetup(p)).toMatch(
      /claude mcp add --scope user officemates -- \/opt\/node\/bin\/node/,
    )
    const result = await applyClaudeSetup(p, home, fake.run)
    expect(result.mcpRegistered).toBe(true)
    expect(result.backupPath && readFileSync(result.backupPath, 'utf8')).toBe(original)
    expect(result.backupPath).toMatch(/settings\.json\.officemates-backup-\d{8}-\d{6}$/)
    expect(fake.calls[0]).toEqual([
      'mcp',
      'add',
      '--scope',
      'user',
      'officemates',
      '--',
      '/opt/node/bin/node',
      '/opt/officemates/dist/cli.mjs',
      'mcp',
    ])
    const installed = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'))
    expect(installed.model).toBe('opus')
    expect(installed.hooks.Stop).toHaveLength(2)
    expect(installed.hooks.Stop[0]).toEqual({ hooks: [{ type: 'command', command: 'say done' }] })
    expect(installed.permissions.allow).toEqual(['Bash(npm test)', ALLOW_RULE])
    expect(installed.permissions.deny).toEqual([DENY_HOOK_RULE])
    expect(readManifest(home)?.mcp.registered).toBe(true)

    // Running setup again changes nothing and registers nothing twice.
    const again = await applyClaudeSetup(planClaudeSetup({ plan, home, env: env(configDir) }), home, fake.run)
    expect(again.updated).toBe(false)
    expect(fake.calls).toHaveLength(1)

    const un = await uninstallClaude(home, fake.run, env(configDir))
    expect(un).toMatchObject({ restoredOriginal: true, mcpRemoved: true, hadManifest: true })
    expect(fake.calls[1]).toEqual(['mcp', 'remove', '--scope', 'user', 'officemates'])
    expect(readFileSync(join(configDir, 'settings.json'), 'utf8')).toBe(original)
    expect(readManifest(home)).toBeUndefined()
  })

  it('keeps changes the user made in between and removes only what it added', async () => {
    const home = temp()
    const configDir = temp('om-claude-')
    writeFileSync(join(configDir, 'settings.json'), '{"model":"opus"}\n')
    const fake = fakeRunClaude()
    await applyClaudeSetup(
      planClaudeSetup({ plan, home, env: env(configDir), allowTools: false }),
      home,
      fake.run,
    )
    const edited = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'))
    expect(edited.permissions.allow).toBeUndefined()
    edited.theme = 'dark'
    edited.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] })
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify(edited))
    await uninstallClaude(home, fake.run, env(configDir))
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'))).toEqual({
      model: 'opus',
      theme: 'dark',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] }] },
    })
  })

  it('removes a settings file it created and refreshes paths on a second setup', async () => {
    const home = temp()
    const configDir = temp('om-claude-')
    const fake = fakeRunClaude()
    await applyClaudeSetup(planClaudeSetup({ plan, home, env: env(configDir) }), home, fake.run)
    const moved: InstallPlan = {
      ...plan,
      mcp: { command: '/new/node', args: ['/new/dist/cli.mjs', 'mcp'] },
      hook: (event) => ({ command: '/new/node', args: ['/new/dist/hook.mjs', event] }),
    }
    await applyClaudeSetup(planClaudeSetup({ plan: moved, home, env: env(configDir) }), home, fake.run)
    const text = readFileSync(join(configDir, 'settings.json'), 'utf8')
    expect(text).toContain('/new/dist/hook.mjs')
    expect(text).not.toContain('/opt/officemates/dist/hook.mjs')
    expect(fake.calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['mcp add', 'mcp remove', 'mcp add'])
    const un = await uninstallClaude(home, fake.run, env(configDir))
    expect(un.removedFile).toBe(true)
    expect(existsSync(join(configDir, 'settings.json'))).toBe(false)
  })

  it('cleans up by marker when the manifest is gone, but only with force', async () => {
    const home = temp()
    const configDir = temp('om-claude-')
    const fake = fakeRunClaude()
    await applyClaudeSetup(planClaudeSetup({ plan, home, env: env(configDir) }), home, fake.run)
    rmSync(join(home, 'setup'), { recursive: true })
    await uninstallClaude(home, fake.run, env(configDir), { force: true })
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'))).toEqual({})
  })

  it('without a manifest, lists what it would remove and touches nothing unless forced (review finding)', async () => {
    const home = temp()
    const configDir = temp('om-claude-')
    // The user's own officemates setup (not made by `officemates setup`): their rules and server.
    const own = {
      permissions: { allow: [ALLOW_RULE, 'Bash(npm test)'], deny: [DENY_HOOK_RULE] },
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: '/x/officemates/dist/hook.mjs', args: ['listen'] }] }],
      },
    }
    const text = `${JSON.stringify(own, null, 2)}\n`
    writeFileSync(join(configDir, 'settings.json'), text)
    const fake = fakeRunClaude()
    const r = await uninstallClaude(home, fake.run, env(configDir))
    expect(r.needsForce).toBe(true)
    expect(r.wouldRemove?.join('\n')).toMatch(/mcp__officemates__\*/)
    expect(r.wouldRemove?.join('\n')).toMatch(/MCP server/)
    expect(readFileSync(join(configDir, 'settings.json'), 'utf8')).toBe(text)
    expect(fake.calls).toEqual([])
  })

  it('refuses to touch a settings file it cannot parse', async () => {
    const home = temp()
    const configDir = temp('om-claude-')
    writeFileSync(join(configDir, 'settings.json'), '{ "model": ')
    await expect(
      applyClaudeSetup(planClaudeSetup({ plan, home, env: env(configDir) }), home, fakeRunClaude().run),
    ).rejects.toThrow(/not valid JSON/)
    expect(readFileSync(join(configDir, 'settings.json'), 'utf8')).toBe('{ "model": ')
  })

  it('runs end to end through the CLI with --yes on a temp HOME and a fake claude', async () => {
    const home = temp()
    const fakeHome = temp('om-home-')
    const bin = temp('om-bin-')
    const fake = writeFakeClaude(bin)
    const log = join(bin, 'log.jsonl')
    const e = cleanEnv({
      HOME: fakeHome,
      OFFICEMATES_HOME: home,
      OFFICEMATES_CLAUDE_BIN: fake,
      FAKE_CLAUDE_LOG: log,
    })
    const denied = await runCli(['setup', 'claude'], { env: e })
    expect(denied.code).toBe(1)
    expect(denied.stdout).toMatch(/will make these changes/)
    expect(existsSync(join(fakeHome, '.claude', 'settings.json'))).toBe(false)
    const ok = await runCli(['setup', 'claude', '--yes'], { env: e })
    expect(ok.code).toBe(0)
    expect(existsSync(join(fakeHome, '.claude', 'settings.json'))).toBe(true)
    const un = await runCli(['uninstall', 'claude'], { env: e })
    expect(un.code).toBe(0)
    expect(existsSync(join(fakeHome, '.claude', 'settings.json'))).toBe(false)
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { args: string[] }).args.slice(0, 2).join(' '))
    expect(calls).toEqual(['mcp add', 'mcp remove'])
  })
})

describe('setup codex / uninstall codex (experimental)', () => {
  it('adds a marked MCP block and hooks, then removes exactly them', () => {
    const home = temp()
    const codexHome = temp('om-codex-')
    const original = 'model = "gpt-5"\n\n[profiles.fast]\nmodel = "gpt-5-mini"\n'
    writeFileSync(join(codexHome, 'config.toml'), original)
    const hooksOriginal =
      '{\n  "hooks": {\n    "Stop": [ { "hooks": [ { "type": "command", "command": "notify-me" } ] } ]\n  }\n}\n'
    writeFileSync(join(codexHome, 'hooks.json'), hooksOriginal)
    const p = planCodexSetup(plan, home, { CODEX_HOME: codexHome })
    applyCodexSetup(p, home)
    const config = readFileSync(join(codexHome, 'config.toml'), 'utf8')
    expect(config.startsWith(original.trimEnd())).toBe(true)
    expect(config).toContain(CODEX_BLOCK_BEGIN)
    expect(config).toContain('[mcp_servers.officemates]')
    expect(config).toContain('default_tools_approval_mode = "approve"')
    expect(config).toContain(`OFFICEMATES_HOME = "${home}"`)
    const hooks = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8'))
    expect(hooks.hooks.Stop).toHaveLength(2)
    expect(hooks.hooks.PreToolUse[0].hooks[0].command).toBe(
      '/opt/node/bin/node /opt/officemates/dist/hook.mjs PreToolUse --vendor codex',
    )
    expect(hooks.hooks.SessionEnd[0].hooks[0].timeout).toBeLessThanOrEqual(3)
    applyCodexSetup(planCodexSetup(plan, home, { CODEX_HOME: codexHome }), home)
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8').split(CODEX_BLOCK_BEGIN)).toHaveLength(2)
    const r = uninstallCodex(home, { CODEX_HOME: codexHome })
    expect(r).toMatchObject({ configChanged: true, hooksChanged: true })
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe(original)
    expect(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).toBe(hooksOriginal)
  })

  it('creates and then deletes files that did not exist, and refuses a hand-made server table', () => {
    const home = temp()
    const codexHome = temp('om-codex-')
    applyCodexSetup(planCodexSetup(plan, home, { CODEX_HOME: codexHome }), home)
    uninstallCodex(home, { CODEX_HOME: codexHome })
    expect(existsSync(join(codexHome, 'config.toml'))).toBe(false)
    expect(existsSync(join(codexHome, 'hooks.json'))).toBe(false)
    mkdirSync(codexHome, { recursive: true })
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.officemates]\ncommand = "x"\n')
    expect(() => applyCodexSetup(planCodexSetup(plan, home, { CODEX_HOME: codexHome }), home)).toThrow(
      /already defines/,
    )
  })

  it('backs up config.toml and hooks.json before the first change and says so (review finding)', () => {
    const home = temp()
    const codexHome = temp('om-codex-')
    const original = 'model = "gpt-5"\n'
    writeFileSync(join(codexHome, 'config.toml'), original)
    writeFileSync(join(codexHome, 'hooks.json'), '{}\n')
    const p = planCodexSetup(plan, home, { CODEX_HOME: codexHome })
    expect(describeCodexSetup(p)).toMatch(/Back up .*config\.toml/)
    applyCodexSetup(p, home)
    const backups = readdirSync(codexHome).filter((f) => f.includes('.officemates-backup-'))
    expect(backups.some((f) => f.startsWith('config.toml.officemates-backup-'))).toBe(true)
    expect(backups.some((f) => f.startsWith('hooks.json.officemates-backup-'))).toBe(true)
    const cfgBackup = backups.find((f) => f.startsWith('config.toml.'))
    expect(readFileSync(join(codexHome, cfgBackup ?? ''), 'utf8')).toBe(original)
    const manifest = JSON.parse(readFileSync(join(home, 'setup', 'codex.json'), 'utf8')) as {
      backupPaths?: string[]
    }
    expect(manifest.backupPaths?.length).toBe(2)
    // A second setup keeps the first backup instead of making another.
    applyCodexSetup(planCodexSetup(plan, home, { CODEX_HOME: codexHome }), home)
    expect(readdirSync(codexHome).filter((f) => f.includes('.officemates-backup-'))).toHaveLength(2)
  })

  it('quotes shell words and strips only the managed block', () => {
    expect(shellQuote('/a b/node')).toBe(`'/a b/node'`)
    expect(shellQuote("it's")).toBe(`'it'\\''s'`)
    expect(shellQuote('/plain/path')).toBe('/plain/path')
    const text = `a = 1\n\n${CODEX_BLOCK_BEGIN}\n[mcp_servers.officemates]\n# <<< officemates\n`
    expect(stripCodexBlock(text)).toEqual({ text: 'a = 1\n', found: true })
    expect(hasForeignServerTable(text)).toBe(false)
    expect(hasForeignServerTable('[mcp_servers."officemates"]\n')).toBe(true)
  })
})
