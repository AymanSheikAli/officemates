// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Claude Code hook placeholders such as ${session_id} are literal strings
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildClaudeSettings,
  buildMcpConfig,
  loadSettingsArg,
  mergeSettings,
  splitSettingsArgs,
  wrapperArgv,
} from '../../src/cli/claude-config'
import {
  ALLOW_RULE,
  buildClaudeHooks,
  COMMAND_HOOK_EVENTS,
  DENY_HOOK_RULE,
  type HooksConfig,
  hookInput,
  isOfficematesHandler,
  MCP_TOOL_HOOK_EVENTS,
  type McpToolHandler,
  PLUGIN_MCP_SERVER,
} from '../../src/cli/claude-hooks'
import type { InstallPlan } from '../../src/cli/self'
import { GUARD_SCRIPT, GUARD_TAG } from '../../src/hooks/gate-file'

const plan: InstallPlan = {
  node: '/opt/node/bin/node',
  bundled: true,
  cliScript: '/opt/officemates/dist/cli.mjs',
  hookScript: '/opt/officemates/dist/hook.mjs',
  cli: { command: '/opt/node/bin/node', args: ['/opt/officemates/dist/cli.mjs'] },
  mcp: { command: '/opt/node/bin/node', args: ['/opt/officemates/dist/cli.mjs', 'mcp'] },
  hook: (event) => ({ command: '/opt/node/bin/node', args: ['/opt/officemates/dist/hook.mjs', event] }),
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('hook set (SPEC 13.2)', () => {
  const hooks = buildClaudeHooks({ mcpServer: 'officemates', hookCommand: plan.hook, listener: true })

  it('covers exactly the mcp_tool events plus SessionStart/SessionEnd command hooks', () => {
    expect(Object.keys(hooks).sort()).toEqual([...MCP_TOOL_HOOK_EVENTS, ...COMMAND_HOOK_EVENTS].sort())
    for (const event of MCP_TOOL_HOOK_EVENTS) {
      const handler = hooks[event]?.[0]?.hooks[0] as McpToolHandler
      expect(handler).toMatchObject({ type: 'mcp_tool', server: 'officemates', tool: '_hook' })
      expect(handler.input.hook_event_name).toBe(event)
      expect(handler.input.session_id).toBe('${session_id}')
    }
    for (const event of COMMAND_HOOK_EVENTS) {
      expect(hooks[event]?.[0]?.hooks[0]).toMatchObject({
        type: 'command',
        command: '/opt/node/bin/node',
        args: ['/opt/officemates/dist/hook.mjs', event],
      })
    }
  })

  it('starts an idle listener wherever a session may be left idle, only when asked', () => {
    const listener = {
      type: 'command',
      command: '/opt/node/bin/node',
      args: ['/opt/officemates/dist/hook.mjs', 'listen'],
      async: true,
      asyncRewake: true,
      timeout: 604_800,
    }
    const listening = (set: HooksConfig) =>
      Object.keys(set).filter((e) => set[e]?.[0]?.hooks.some((h) => 'asyncRewake' in h))
    expect(listening(hooks).sort()).toEqual(['SessionStart', 'Stop', 'StopFailure', 'UserPromptSubmit'])
    for (const e of listening(hooks)) expect(hooks[e]?.[0]?.hooks.at(-1)).toEqual(listener)
    const resident = buildClaudeHooks({ mcpServer: 'officemates', hookCommand: plan.hook, listener: false })
    expect(listening(resident)).toEqual([])
  })

  it('guards tool calls with a command of its own, for residents too', () => {
    for (const listener of [true, false]) {
      const set = buildClaudeHooks({ mcpServer: 'officemates', hookCommand: plan.hook, listener })
      expect(set.PreToolUse?.[0]).toMatchObject({ matcher: '*' })
      expect(set.PreToolUse?.[0]?.hooks[1]).toEqual({
        type: 'command',
        command: '/bin/sh',
        args: [
          '-c',
          GUARD_SCRIPT,
          GUARD_TAG,
          '/opt/node/bin/node',
          '/opt/officemates/dist/hook.mjs',
          'guard',
        ],
        timeout: 30,
      })
    }
    // Claude Code replaces placeholders of this form in hook arguments.
    expect(GUARD_SCRIPT).not.toContain('${')
  })

  it('uses tool matchers only on tool events and never duplicates a handler on one event', () => {
    for (const [event, groups] of Object.entries(hooks)) {
      const toolEvent = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest'].includes(
        event,
      )
      expect(groups[0]?.matcher).toBe(toolEvent ? '*' : undefined)
      const keys = groups.flatMap((g) => g.hooks.map((h) => JSON.stringify(h)))
      expect(new Set(keys).size).toBe(keys.length)
    }
  })

  it('passes the fields the daemon needs per event', () => {
    expect(hookInput('PreToolUse')).toMatchObject({
      tool_input: '${tool_input}',
      tool_use_id: '${tool_use_id}',
      prompt_id: '${prompt_id}',
    })
    expect(hookInput('UserPromptSubmit').prompt).toBe('${prompt}')
    expect(hookInput('Stop')).toMatchObject({
      stop_hook_active: '${stop_hook_active}',
      background_tasks: '${background_tasks}',
    })
    expect(hookInput('PermissionRequest').tool_input).toBe('${tool_input}')
    expect(hookInput('SubagentStart')).toMatchObject({ agent_id: '${agent_id}', agent_type: '${agent_type}' })
    // Large payloads the daemon never reads stay out of the hot path.
    expect(hookInput('PostToolUse')).not.toHaveProperty('tool_response')
    expect(hookInput('PostToolBatch')).not.toHaveProperty('tool_calls')
  })

  it('recognises its own handlers for uninstall', () => {
    expect(isOfficematesHandler({ type: 'mcp_tool', server: 'officemates', tool: '_hook' })).toBe(true)
    expect(isOfficematesHandler({ type: 'mcp_tool', server: PLUGIN_MCP_SERVER, tool: '_hook' })).toBe(false)
    expect(
      isOfficematesHandler({
        type: 'command',
        command: 'node',
        args: ['/x/officemates/dist/hook.mjs', 'Stop'],
      }),
    ).toBe(true)
    // Also from a folder without our name in it.
    const guard = buildClaudeHooks({
      mcpServer: 'officemates',
      hookCommand: (event) => ({ command: 'node', args: ['/x/dist/hook.mjs', event] }),
      listener: false,
    }).PreToolUse?.[0]?.hooks[1]
    expect(isOfficematesHandler(guard)).toBe(true)
    expect(isOfficematesHandler({ type: 'command', command: '/usr/bin/say done' })).toBe(false)
    expect(isOfficematesHandler({ type: 'command', command: '/bin/sh', args: ['-c', 'true', 'x'] })).toBe(
      false,
    )
  })
})

describe('per-run settings and mcp config', () => {
  it('pins absolute paths, allows our tools and hides _hook', () => {
    const s = buildClaudeSettings(plan, { listener: true, allowTools: true })
    expect(s.permissions).toEqual({ allow: [ALLOW_RULE], deny: [DENY_HOOK_RULE] })
    expect(ALLOW_RULE).toBe('mcp__officemates__*')
    expect(DENY_HOOK_RULE).toBe('mcp__officemates___hook')
    expect(s.crossSessionInbound).toBeUndefined()
    const r = buildClaudeSettings(plan, {
      listener: false,
      allowTools: true,
      refuseNativeInbound: true,
      deny: ['SendMessage'],
    })
    expect(r.crossSessionInbound).toBe('refuse')
    expect(r.permissions.deny).toEqual([DENY_HOOK_RULE, 'SendMessage'])
    expect(buildMcpConfig(plan, { OFFICEMATES_AGENT_ID: 'a_x' })).toEqual({
      mcpServers: {
        officemates: {
          type: 'stdio',
          command: '/opt/node/bin/node',
          args: ['/opt/officemates/dist/cli.mjs', 'mcp'],
          env: { OFFICEMATES_AGENT_ID: 'a_x' },
        },
      },
    })
    expect(buildMcpConfig(plan).mcpServers.officemates).not.toHaveProperty('env')
  })

  it('merges into user settings without losing or duplicating anything', () => {
    const ours = buildClaudeSettings(plan, { listener: true, allowTools: true })
    const user = {
      model: 'sonnet',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
      permissions: { allow: ['Bash(npm test)'], deny: ['WebFetch'] },
      crossSessionInbound: 'accept',
    }
    const merged = mergeSettings(user, ours) as typeof user & { hooks: Record<string, unknown[]> }
    expect(merged.model).toBe('sonnet')
    expect(merged.crossSessionInbound).toBe('accept')
    expect(merged.hooks.Stop).toHaveLength(2)
    expect(merged.hooks.Stop?.[0]).toEqual(user.hooks.Stop[0])
    expect(merged.permissions).toEqual({
      allow: ['Bash(npm test)', ALLOW_RULE],
      deny: ['WebFetch', DENY_HOOK_RULE],
    })
    expect(mergeSettings(merged, ours)).toEqual(merged)
    expect(user.hooks.Stop).toHaveLength(1)
    expect(mergeSettings('nonsense', ours)).toMatchObject({ hooks: ours.hooks })
  })

  it('splits --settings out of claude args and keeps everything else in order', () => {
    expect(
      splitSettingsArgs(['--model', 'sonnet', '--settings', 'a.json', '-p', 'hi', '--settings={"x":1}']),
    ).toEqual({
      settings: ['a.json', '{"x":1}'],
      rest: ['--model', 'sonnet', '-p', 'hi'],
    })
    expect(splitSettingsArgs(['-p', '--', '--settings', 'x'])).toEqual({
      settings: [],
      rest: ['-p', '--', '--settings', 'x'],
    })
    expect(() => splitSettingsArgs(['--settings'])).toThrow(/needs/)
  })

  it('uses the --flag=value form so a following prompt is never swallowed', () => {
    expect(wrapperArgv('/s.json', '/m.json', ['fix the bug'])).toEqual([
      '--settings=/s.json',
      '--mcp-config=/m.json',
      'fix the bug',
    ])
  })

  it('loads --settings from a file or inline JSON and explains bad input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'om-settings-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'user.json'), '{"model":"opus"}')
    expect(loadSettingsArg('user.json', dir)).toEqual({ model: 'opus' })
    expect(loadSettingsArg(' {"a":1}')).toEqual({ a: 1 })
    expect(() => loadSettingsArg('{oops')).toThrow(/not valid JSON/)
    expect(() => loadSettingsArg('missing.json', dir)).toThrow(/cannot read/)
  })
})
