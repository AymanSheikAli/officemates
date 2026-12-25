import { describe, expect, it } from 'vitest'
import { hookBool, hookJson, hookString, normalizeHookPayload } from '../../src/daemon/payload'

describe('hook payload normalization', () => {
  it('reads a command hook stdin payload as is', () => {
    const p = normalizeHookPayload('PreToolUse', {
      session_id: 'c783addb',
      prompt_id: '7839f891',
      permission_mode: 'default',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi', description: 'Print hi' },
      tool_use_id: 'toolu_01',
      cwd: '/w',
    })
    expect(p).toMatchObject({
      event: 'PreToolUse',
      sessionId: 'c783addb',
      promptId: '7839f891',
      toolName: 'Bash',
      toolUseId: 'toolu_01',
      cwd: '/w',
      toolInput: { command: 'echo hi', description: 'Print hi' },
      stopHookActive: false,
    })
  })

  it('reads an mcp_tool hook input with substituted strings (verified shapes)', () => {
    // As Claude Code 2.1.316 sent them: objects as JSON strings, missing fields as "".
    const p = normalizeHookPayload('PreToolUse', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'toolu_01W9',
      tool_input: '{"command":"echo hi","description":"Run echo hi"}',
      command: 'echo hi',
      permission_mode: 'default',
      agent_id: '',
      effort: '{"level":"medium"}',
      mcp_server: '',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: an unexpanded hook placeholder, on purpose
      prompt_id: '${prompt_id}',
    })
    expect(p.toolInput).toEqual({ command: 'echo hi', description: 'Run echo hi' })
    expect(p.subagentId).toBeUndefined()
    expect(p.promptId).toBeUndefined()
  })

  it('rebuilds tool_input from flattened fields when the whole object was not passed', () => {
    const p = normalizeHookPayload('PreToolUse', { tool_name: 'Edit', file_path: '/w/a.ts', command: '' })
    expect(p.toolInput).toEqual({ file_path: '/w/a.ts' })
  })

  it('parses Stop fields that arrive as strings', () => {
    const p = normalizeHookPayload('Stop', {
      stop_hook_active: 'true',
      background_tasks: '[{"id":"t1","type":"subagent","status":"running"}]',
      session_crons: '[]',
      last_assistant_message: 'DONE',
    })
    expect(p.stopHookActive).toBe(true)
    expect(p.backgroundTasks).toHaveLength(1)
    expect(p.lastAssistantMessage).toBe('DONE')
    expect(normalizeHookPayload('Stop', { stop_hook_active: 'false', background_tasks: '[]' })).toMatchObject(
      {
        stopHookActive: false,
        backgroundTasks: [],
      },
    )
  })

  it('keeps a final text that looks like a missing value, and long Markdown as it is', () => {
    const last = (text: unknown) =>
      normalizeHookPayload('Stop', { last_assistant_message: text }).lastAssistantMessage
    expect(last('null')).toBe('null')
    expect(last('')).toBeUndefined()
    const long = `# Title\n\n${'- "item" with \\ and \t\n'.repeat(2_000)}`
    expect(last(long)).toBe(long)
  })

  it('takes the event from the input, then from the caller', () => {
    expect(normalizeHookPayload('X', { event: 'Stop' }).event).toBe('Stop')
    expect(normalizeHookPayload('X', { hook_event_name: 'SessionEnd' }).event).toBe('SessionEnd')
    expect(normalizeHookPayload('UserPromptSubmit', {}).event).toBe('UserPromptSubmit')
  })

  it('reads subagent, session and cursor fields', () => {
    const p = normalizeHookPayload('SubagentStart', {
      agent_id: 'a07d3e9b',
      agent_type: 'general-purpose',
      source: 'clear',
      reason: 'prompt_input_exit',
      cursor_version: '1.7.0',
      model: 'claude-x',
    })
    expect(p).toMatchObject({
      subagentId: 'a07d3e9b',
      subagentType: 'general-purpose',
      source: 'clear',
      reason: 'prompt_input_exit',
      cursorVersion: '1.7.0',
      model: 'claude-x',
    })
  })

  it('helpers treat placeholders and junk as missing', () => {
    expect(hookString('')).toBeUndefined()
    // biome-ignore lint/suspicious/noTemplateCurlyInString: an unexpanded hook placeholder, on purpose
    expect(hookString('${x.y}')).toBeUndefined()
    expect(hookString('undefined')).toBeUndefined()
    expect(hookString(12)).toBe('12')
    expect(hookString({})).toBeUndefined()
    expect(hookBool('true')).toBe(true)
    expect(hookBool('yes')).toBe(false)
    expect(hookJson('not json')).toBeUndefined()
    expect(hookJson('{bad')).toBeUndefined()
    expect(hookJson({ a: 1 })).toEqual({ a: 1 })
  })
})
