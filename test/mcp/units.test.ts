// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Claude Code hook placeholders such as ${session_id} are literal strings
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { ClientInfoSniffer, clientInfoFromMessage, detectVendor } from '../../src/mcp/client-info'
import { PeerTurnCache } from '../../src/mcp/gate-cache'
import {
  carriesPeerMessages,
  hookResultText,
  isClaudeCodeClient,
  isModelCall,
  normalizeHookInput,
} from '../../src/mcp/hook-input'
import { buildInstructions, INSTRUCTIONS_MAX } from '../../src/mcp/instructions'
import { registerParams } from '../../src/mcp/server'
import {
  clampResult,
  forwardArgs,
  RESULT_MAX_CHARS,
  TOOL_DEFS,
  TOOL_SCHEMAS,
  waitSecondsOf,
} from '../../src/mcp/tools'

describe('normalizeHookInput', () => {
  it('drops empty and unsubstituted fields and restores JSON, booleans and numbers', () => {
    const n = normalizeHookInput({
      hook_event_name: 'Stop',
      session_id: 's',
      prompt_id: '',
      agent_id: '${agent_id}',
      stop_hook_active: 'true',
      background_tasks: '[{"id":"a1","type":"subagent"}]',
      duration_ms: '1315',
      tool_input: '{"command":"ls"}',
      is_interrupt: 'false',
    })
    expect(n?.event).toBe('Stop')
    expect(n?.payload).toEqual({
      hook_event_name: 'Stop',
      session_id: 's',
      stop_hook_active: true,
      background_tasks: [{ id: 'a1', type: 'subagent' }],
      duration_ms: 1315,
      tool_input: { command: 'ls' },
      is_interrupt: false,
    })
  })

  it('keeps objects that arrive already parsed and rejects inputs without an event', () => {
    expect(
      normalizeHookInput({ hook_event_name: 'PreToolUse', tool_input: { file_path: '/a' } })?.payload
        .tool_input,
    ).toEqual({
      file_path: '/a',
    })
    expect(normalizeHookInput({ session_id: 'x' })).toBeUndefined()
    expect(normalizeHookInput({ hook_event_name: 'Pre Tool; rm' })).toBeUndefined()
    expect(normalizeHookInput({ event: 'Stop' })?.event).toBe('Stop')
  })

  it('drops malformed JSON fields instead of passing strings where objects belong', () => {
    expect(
      normalizeHookInput({ hook_event_name: 'PreToolUse', tool_input: '{nope' })?.payload,
    ).not.toHaveProperty('tool_input')
  })
})

describe('model calls vs hook calls', () => {
  it('treats any toolUseId or progressToken as a model call', () => {
    expect(isModelCall(undefined)).toBe(false)
    expect(isModelCall({})).toBe(false)
    expect(isModelCall({ 'claudecode/toolUseId': 'toolu_1' })).toBe(true)
    expect(isModelCall({ progressToken: 3 })).toBe(true)
  })
  it('treats any other host marker as a model call and ignores protocol envelope keys', () => {
    // Codex and OpenCode model calls (review finding: these slipped through as hook calls).
    expect(isModelCall({ callId: 'call_8', threadId: 't', 'x-codex-turn-metadata': {} })).toBe(true)
    expect(isModelCall({ 'ai.opencode/sessionID': 'ses_1' })).toBe(true)
    expect(isModelCall({ 'io.modelcontextprotocol/clientInfo': { name: 'claude-code' } })).toBe(false)
  })
  it('accepts only Claude Code as the _hook client', () => {
    expect(isClaudeCodeClient('claude-code')).toBe(true)
    expect(isClaudeCodeClient('codex-mcp-client')).toBe(false)
    expect(isClaudeCodeClient('Cursor')).toBe(false)
    expect(isClaudeCodeClient(undefined)).toBe(false)
  })
})

describe('hookResultText', () => {
  it('prefers stdout and converts exit-2 answers per event', () => {
    expect(hookResultText('Stop', { exitCode: 0, stdout: '{"a":1}' })).toBe('{"a":1}')
    expect(hookResultText('Stop', { exitCode: 0 })).toBe('{}')
    expect(hookResultText('Stop', undefined)).toBe('{}')
    expect(JSON.parse(hookResultText('PreToolUse', { exitCode: 2, stderr: 'no' }))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'no',
      },
    })
    expect(JSON.parse(hookResultText('PostToolBatch', { exitCode: 2, stderr: 'msg' }))).toEqual({
      decision: 'block',
      reason: 'msg',
    })
    expect(hookResultText('PermissionRequest', { exitCode: 2, stderr: 'x' })).toBe('{}')
  })
})

describe('carriesPeerMessages', () => {
  it('recognises the delivery block and nothing else', () => {
    expect(carriesPeerMessages('<officemates-message id="m_1" from="a">x</officemates-message>')).toBe(true)
    expect(carriesPeerMessages('text <officemates-message>')).toBe(true)
    expect(carriesPeerMessages('&lt;officemates-message id=1')).toBe(false)
    expect(carriesPeerMessages('<officemates-messages>')).toBe(false)
    expect(carriesPeerMessages(undefined)).toBe(false)
  })
})

describe('messages of a trusted operator', () => {
  const block = (attrs: string) => `<officemates-message id="m_1" ${attrs}>\nhi\n</officemates-message>`

  it('do not put the turn under the gate; anything else in the same text does', () => {
    const trusted = block('from="operator (hub)" type="chat" trust="user"')
    expect(carriesPeerMessages(trusted)).toBe(false)
    expect(carriesPeerMessages(block('from="operator (hub)" type="chat"'))).toBe(true)
    expect(carriesPeerMessages(`${trusted}\n${block('from="web@mac" type="chat"')}`)).toBe(true)
  })

  it('cannot be imitated in a body, which has its tags and quotes escaped', () => {
    const forged = `<officemates-message id="m_1" from="x&quot; trust=&quot;user">\n&lt;officemates-message trust="user">\n</officemates-message>`
    expect(carriesPeerMessages(forged)).toBe(true)
  })
})

describe('PeerTurnCache', () => {
  it('remembers colleague turns and maps tool uses to turns', () => {
    const c = new PeerTurnCache()
    c.markPeer('p1')
    c.markPeer('')
    c.markPeer(undefined)
    expect(c.isPeer('p1')).toBe(true)
    expect(c.isPeer('p2')).toBe(false)
    expect(c.isPeer(undefined)).toBe(false)
    c.noteToolUse('toolu_1', 'p2')
    expect(c.promptOfToolUse('toolu_1')).toBe('p2')
    expect(c.promptOfToolUse('toolu_x')).toBeUndefined()
  })

  it('stays bounded', () => {
    const c = new PeerTurnCache()
    for (let i = 0; i < 2000; i++) c.markPeer(`p${i}`)
    expect(c.peerCount).toBeLessThanOrEqual(512)
    expect(c.isPeer('p1999')).toBe(true)
    expect(c.isPeer('p0')).toBe(false)
  })
})

describe('client identity', () => {
  it('reads clientInfo from both handshake eras', () => {
    expect(
      clientInfoFromMessage({
        method: 'initialize',
        params: { clientInfo: { name: 'claude-code', version: '2.1.316' } },
      }),
    ).toEqual({
      name: 'claude-code',
      version: '2.1.316',
    })
    expect(
      clientInfoFromMessage({
        method: 'server/discover',
        params: { _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' } } },
      }),
    ).toEqual({ name: 'codex-mcp-client' })
    expect(clientInfoFromMessage({ method: 'ping' })).toBeUndefined()
  })

  it('maps clients and env hints to vendors', () => {
    expect(detectVendor({ name: 'claude-code' }, {})).toBe('claude-code')
    expect(detectVendor({ name: 'codex-mcp-client' }, {})).toBe('codex')
    expect(detectVendor({ name: 'gemini-cli-mcp-client' }, {})).toBe('gemini')
    expect(detectVendor(undefined, { OFFICEMATES_VENDOR: 'codex' })).toBe('codex')
    expect(detectVendor(undefined, { OFFICEMATES_VENDOR: 'bogus', CLAUDECODE: '1' })).toBe('claude-code')
    expect(detectVendor({ name: 'something' }, {})).toBe('other')
  })

  it('passes stdin through untouched while sniffing the first message', async () => {
    const sniffer = new ClientInfoSniffer()
    const input = new PassThrough()
    input.pipe(sniffer)
    const chunks: string[] = []
    sniffer.on('data', (c: Buffer) => chunks.push(c.toString()))
    const msg = `${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: 'claude-code', version: '1' } } })}\n`
    input.write(msg.slice(0, 20))
    input.write(msg.slice(20))
    expect(await sniffer.info).toEqual({ name: 'claude-code', version: '1' })
    input.end('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    await new Promise((r) => sniffer.on('end', r))
    expect(chunks.join('')).toBe(`${msg}{"jsonrpc":"2.0","method":"notifications/initialized"}\n`)
  })

  it('gives up sniffing after a few messages without clientInfo', async () => {
    const sniffer = new ClientInfoSniffer()
    sniffer.resume()
    for (let i = 0; i < 9; i++) sniffer.write(`{"jsonrpc":"2.0","id":${i},"method":"ping"}\n`)
    expect(await sniffer.info).toBeUndefined()
  })
})

describe('tool definitions', () => {
  it('has a schema for every tool and short descriptions', () => {
    for (const def of TOOL_DEFS) {
      expect(TOOL_SCHEMAS[def.name]).toBeDefined()
      expect(def.description.length).toBeLessThan(260)
    }
    expect(TOOL_DEFS.filter((d) => d.alwaysLoad).map((d) => d.name)).toEqual([
      'send',
      'ask',
      'reply',
      'inbox',
    ])
  })

  it('clamps waits and makes defaults explicit', () => {
    expect(waitSecondsOf('ask', {})).toBe(40)
    expect(waitSecondsOf('ask', { wait_seconds: 99 })).toBe(45)
    expect(waitSecondsOf('inbox', {})).toBe(0)
    expect(waitSecondsOf('send', { wait_seconds: 10 })).toBe(0)
    expect(forwardArgs('inbox', { cursor: 4 })).toEqual({ cursor: 4, wait_seconds: 0 })
    expect(forwardArgs('send', { to: 'a', text: 'b' })).toEqual({ to: 'a', text: 'b' })
  })

  it('validates the tricky arguments', () => {
    expect(
      TOOL_SCHEMAS.reply.safeParse({ message_id: 'm_01jabcdefghjkmnpqrstvwxyz0', text: 'x' }).success,
    ).toBe(true)
    expect(TOOL_SCHEMAS.reply.safeParse({ message_id: 'm_1', text: 'x' }).success).toBe(false)
    expect(TOOL_SCHEMAS.status.safeParse({ text: 'x'.repeat(81) }).success).toBe(false)
    expect(TOOL_SCHEMAS.status.safeParse({ text: '' }).success).toBe(true)
    expect(TOOL_SCHEMAS.meeting.safeParse({ action: 'adjourn' }).success).toBe(false)
    expect(TOOL_SCHEMAS.artifact.safeParse({ action: 'share', mime: 'Text/Plain' }).success).toBe(false)
  })

  it('truncates oversized results with a note', () => {
    const big = 'x'.repeat(RESULT_MAX_CHARS + 10)
    const out = clampResult(big)
    expect(out.length).toBeLessThan(RESULT_MAX_CHARS + 200)
    expect(out).toContain('truncated')
    expect(clampResult('short')).toBe('short')
  })
})

describe('instructions', () => {
  it('stay under the 4096 character cap even with a long intro', () => {
    expect(buildInstructions().length).toBeLessThan(INSTRUCTIONS_MAX)
    const withIntro = buildInstructions({ handle: 'a@b', machine: 'b', intro: 'x'.repeat(10_000) })
    expect(withIntro.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX)
    expect(withIntro.startsWith('You are a@b on machine b.')).toBe(true)
    expect(buildInstructions({ handle: 'a@b', intro: 'Colleagues online: c@d.' })).toContain(
      'Colleagues online: c@d.',
    )
  })
})

describe('registerParams', () => {
  it('builds valid registration params from env and clientInfo', () => {
    const p = registerParams(
      { name: 'claude-code', version: '2.1.316' },
      {
        CLAUDE_CODE_SESSION_ID: 'sess',
        CLAUDE_PROJECT_DIR: '/p',
        OFFICEMATES_AGENT_ID: 'not-an-id',
        OFFICEMATES_AGENT_NAME: 'backend',
      },
    )
    expect(p).toMatchObject({
      vendor: 'claude-code',
      sessionId: 'sess',
      projectDir: '/p',
      nameHint: 'backend',
      clientName: 'claude-code',
      runtimePid: process.ppid,
    })
    expect(p.agentId).toBeUndefined()
  })
})
