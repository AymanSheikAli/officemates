// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Claude Code hook placeholders such as ${session_id} are literal strings
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildClaudeHooks,
  COMMAND_HOOK_EVENTS,
  LISTENER_TIMEOUT_SECONDS,
  MCP_TOOL_HOOK_EVENTS,
  PLUGIN_MCP_SERVER,
} from '../../src/cli/claude-hooks'

const ROOT = resolve(__dirname, '../..')
const PLUGIN = join(ROOT, 'plugin')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const json = <T = Record<string, unknown>>(p: string) => JSON.parse(read(p)) as T
const pkg = json<{ version: string }>('package.json')

describe('plugin manifest', () => {
  const manifest = json<{
    name: string
    version: string
    mcpServers: Record<string, { command: string; args: string[] }>
  }>('plugin/.claude-plugin/plugin.json')

  it('names the plugin and its MCP server officemates and runs the bundled CLI', () => {
    expect(manifest.name).toBe('officemates')
    expect(manifest.version).toBe(pkg.version)
    expect(manifest.mcpServers).toEqual({
      officemates: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs', 'mcp'] },
    })
    expect(PLUGIN_MCP_SERVER).toBe('plugin:officemates:officemates')
  })

  it('never mentions an AI vendor as author', () => {
    for (const file of [
      'plugin/.claude-plugin/plugin.json',
      '.claude-plugin/marketplace.json',
      'plugin/README.md',
    ]) {
      expect(read(file)).not.toMatch(/anthropic|claude code generated|co-authored/i)
    }
  })
})

describe('plugin hooks', () => {
  const file = json<{
    description: string
    hooks: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]>
  }>('plugin/hooks/hooks.json')

  it('is exactly what the shared hook builder produces (run npm run build:plugin after changing it)', () => {
    const expected = buildClaudeHooks({
      mcpServer: PLUGIN_MCP_SERVER,
      hookCommand: (event) => ({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs', event] }),
      listener: true,
    })
    expect(file.hooks).toEqual(JSON.parse(JSON.stringify(expected)))
  })

  it('uses the wrapper format with the 13.2 event set', () => {
    expect(typeof file.description).toBe('string')
    expect(Object.keys(file.hooks).sort()).toEqual([...MCP_TOOL_HOOK_EVENTS, ...COMMAND_HOOK_EVENTS].sort())
    for (const event of MCP_TOOL_HOOK_EVENTS) {
      expect(file.hooks[event]?.[0]?.hooks[0]).toMatchObject({
        type: 'mcp_tool',
        server: 'plugin:officemates:officemates',
        tool: '_hook',
      })
    }
    for (const event of COMMAND_HOOK_EVENTS) {
      expect(file.hooks[event]?.[0]?.hooks[0]).toMatchObject({
        type: 'command',
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs', event],
      })
    }
    const stop = file.hooks.Stop?.[0]?.hooks ?? []
    expect(stop[1]).toMatchObject({
      args: ['${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs', 'listen'],
      async: true,
      asyncRewake: true,
      timeout: LISTENER_TIMEOUT_SECONDS,
    })
    for (const groups of Object.values(file.hooks)) {
      const keys = groups.flatMap((g) =>
        g.hooks.map((h) => JSON.stringify([h.command, h.args, h.server, h.tool])),
      )
      expect(new Set(keys).size).toBe(keys.length)
    }
  })
})

describe('plugin skill and commands', () => {
  it('ships a skill that explains when to ask, send, meet and share', () => {
    const skill = read('plugin/skills/officemates/SKILL.md')
    const front = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? ''
    expect(front).toMatch(/^name: officemates$/m)
    expect(front).toMatch(/^description: .{40,}/m)
    for (const word of [
      '`send`',
      '`ask`',
      '`reply`',
      '`meeting`',
      '`artifact`',
      '[DECISION]',
      '[TODO]',
      '[STATUS]',
      '[RESULT]',
      'SendMessage',
    ]) {
      expect(skill).toContain(word)
    }
  })

  it('has /officemates:join and /officemates:status running the bundled CLI', () => {
    const join_ = read('plugin/commands/join.md')
    expect(join_).toMatch(/^---\n[\s\S]*description: .+\n[\s\S]*argument-hint: <hub-url> <invite-code>/)
    expect(join_).toContain('node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" join $ARGUMENTS --no-setup --no-wait')
    expect(join_).toMatch(/disable-model-invocation: true/)
    const status = read('plugin/commands/status.md')
    expect(status).toContain('!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" status`')
    expect(status).toMatch(/allowed-tools: Bash\(node:\*\)/)
  })
})

describe('marketplace', () => {
  it('lists the plugin from ./plugin with the package version', () => {
    const m = json<{
      name: string
      owner: { name: string }
      plugins: { name: string; source: string; version: string }[]
    }>('.claude-plugin/marketplace.json')
    expect(m.name).toBe('officemates')
    expect(m.owner.name.length).toBeGreaterThan(0)
    expect(m.plugins).toEqual([
      expect.objectContaining({ name: 'officemates', source: './plugin', version: pkg.version }),
    ])
  })

  it.runIf(process.env.OFFICEMATES_REAL_CLAUDE === '1')('passes `claude plugin validate`', () => {
    for (const dir of [PLUGIN, ROOT]) {
      const out = execFileSync('claude', ['plugin', 'validate', dir], {
        encoding: 'utf8',
        cwd: ROOT,
        timeout: 60_000,
      })
      expect(out).toMatch(/Validation passed/)
    }
  })
})
