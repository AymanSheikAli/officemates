import { describe, expect, it } from 'vitest'
import type { Handoff } from '../../src/daemon/ipc-server'
import { LIMITS } from '../../src/shared/limits'
import { type HubInfo, TEAM_ROOM_ID } from '../../src/shared/protocol'
import { Session } from './session'

// Whole turns of a session, hook by hook, in the order Claude Code 2.1.316 runs them: what reaches the operator
// at the end, and what does not.

describe('a turn that an operator message started', () => {
  it('sends its final text as the answer and ends idle', async () => {
    const s = await Session.open()
    const m = s.say('how far is the release?')
    const wake = await s.wake()
    expect(wake).toContain('the final message of this turn is sent to them')
    expect(s.agent.status.state).toBe('working')
    expect(await s.stop('**Done.** The release is out.')).toBe('')
    expect(s.answers).toEqual([
      expect.objectContaining({
        agentId: s.agent.agentId,
        replyTo: m.envelope.id,
        text: '**Done.** The release is out.',
      }),
    ])
    expect(s.agent.status.state).toBe('idle')
  })

  it('sends the text even when it is the word "null"', async () => {
    const s = await Session.open()
    s.say('what does the function return?')
    await s.wake()
    await s.stop('null')
    expect(s.answers.map((a) => a.text)).toEqual(['null'])
  })

  it('sends it only after the hook was answered', async () => {
    const s = await Session.open()
    s.say('hello')
    await s.wake()
    const r = await s.u.hooks.hook(
      {
        vendor: 'claude-code',
        event: 'Stop',
        payload: { prompt_id: 'p1', stop_hook_active: 'true', last_assistant_message: 'Hi.' },
        via: 'mcp_tool',
        agentId: s.agent.agentId,
        pid: 1,
        ppid: 4242,
        env: {},
      },
      s.u.conn,
    )
    expect(s.answers).toEqual([])
    ;(r as Handoff).done(true)
    expect(s.answers).toHaveLength(1)
  })

  it('scrubs secrets and cuts what is too long', async () => {
    const s = await Session.open({
      deps: {
        scrub: (t) => ({ text: t.replaceAll('hunter2', '[REDACTED]'), count: 1, kinds: ['password'] }),
      },
    })
    s.say('show me the config')
    await s.wake()
    await s.stop(`password: hunter2\n${'a line of the config\n'.repeat(2_000)}`)
    const text = s.answers[0]?.text ?? ''
    expect(text).toMatch(/^password: \[REDACTED\]\n/)
    expect(text.length).toBeLessThanOrEqual(LIMITS.TEXT_MAX)
    expect(text).toMatch(/\n\nThe full answer is in the session on box\.$/)
    expect(s.answers[0]?.redactions).toMatchObject({ count: 1, kinds: ['password'] })
  })

  it('answers, then goes on for a colleague whose message waited; that text stays here', async () => {
    const s = await Session.open()
    s.say('status?')
    await s.wake()
    s.colleagueSays('which port do you use?')
    const more = await s.stop('All green.')
    expect(more).toContain('which port do you use?')
    expect(s.answers.map((a) => a.text)).toEqual(['All green.'])
    expect(s.agent.status.state).toBe('working')
    await s.stop('Told them it is 8080.', { stop_hook_active: 'true' })
    expect(s.answers).toHaveLength(1)
    expect(s.agent.status.state).toBe('idle')
  })

  it('is not ended or answered by one of its subagents', async () => {
    const s = await Session.open()
    s.say('look into the bug')
    await s.wake()
    await s.stop('subagent text', { agent_id: 'sub1' })
    expect(s.answers).toEqual([])
    expect(s.agent.busy).toBe(true)
  })

  it('that failed says why; the next turn is reminded of the message', async () => {
    const s = await Session.open()
    const m = s.say('deploy please')
    await s.wake()
    await s.hook('StopFailure', { error: 'rate_limit', last_assistant_message: 'API Error: 429' })
    expect(s.answers).toEqual([])
    expect(s.agent.status).toMatchObject({ state: 'idle', note: 'rate limit' })
    await s.userPrompt('go on')
    expect(s.agent.status.note).toBeUndefined()
    expect(await s.stop('Going on.')).toContain(`message_id "${m.envelope.id}"`)
    expect(s.answers).toEqual([])
  })
})

describe('final text that may carry what this session read', () => {
  const risky = { needsApproval: () => true } as const

  it('is held back, and the operator is told so', async () => {
    const s = await Session.open({ operatorTrust: 'peer', deps: risky })
    s.say('what is in the env file?')
    await s.wake()
    s.agent.turns.noteTaint(s.agent.turns.forPrompt('p1'), 'read .env')
    await s.stop('DATABASE_URL=postgres://...')
    expect(s.answers.map((a) => a.text)).toEqual([
      'My answer was held back on box: this session read .env, so what it says needs a check there first.',
    ])
  })

  it('goes out when the operator counts as the user of this machine', async () => {
    const s = await Session.open({ operatorTrust: 'user', deps: risky })
    s.say('what is in the env file?')
    await s.wake()
    s.agent.turns.noteTaint(s.agent.turns.forPrompt('p1'), 'read .env')
    await s.stop('It sets the database address.')
    expect(s.answers.map((a) => a.text)).toEqual(['It sets the database address.'])
  })
})

describe('an operator message in the middle of a turn', () => {
  it('asks for a reply; a reply settles it', async () => {
    const s = await Session.open()
    const sent = s.hubTakes()
    await s.userPrompt('refactor the parser')
    const m = s.say('are you nearly done?')
    const ctx = await s.hook('PostToolBatch', { tool_calls: '[]' })
    expect(ctx).toContain(`Send one with the officemates reply tool (message_id "${m.envelope.id}")`)
    const reply = await s.tool('reply', { message_id: m.envelope.id, text: 'ten minutes' })
    expect(reply.isError).toBeUndefined()
    expect(sent).toEqual([
      {
        target: { kind: 'room', roomId: TEAM_ROOM_ID },
        type: 'answer',
        text: 'ten minutes',
        replyTo: m.envelope.id,
      },
    ])
    expect(await s.stop('The parser is refactored.')).toBe('')
    expect(s.answers).toEqual([])
  })

  it('gets one reminder, not two', async () => {
    const s = await Session.open()
    await s.userPrompt('refactor the parser')
    const m = s.say('are you nearly done?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    const nudge = await s.stop('Refactored.')
    expect(nudge).toBe(
      `Officemates: the operator still waits for an answer to their message in the office chat. Send one with the officemates reply tool (message_id "${m.envelope.id}"). One sentence is enough if there is nothing to report.`,
    )
    expect(s.agent.status.state).toBe('working')
    expect(await s.stop('Whatever.', { stop_hook_active: 'true' })).toBe('')
    expect(s.agent.status.state).toBe('idle')
    await s.userPrompt('thanks')
    expect(await s.stop('Welcome.')).toBe('')
    expect(s.answers).toEqual([])
  })

  it('counts from the moment the session really got it', async () => {
    const s = await Session.open()
    await s.userPrompt('refactor the parser')
    s.say('are you nearly done?')
    // The hook client was gone: the message is not in the session.
    await s.hook('PostToolBatch', { tool_calls: '[]' }, false)
    expect(s.agent.operatorChat.unanswered().remind).toEqual([])
    expect(await s.stop('Refactored.')).toContain('are you nearly done?')
  })

  it('that arrives with the last step is handed over at Stop, then reminded of', async () => {
    const s = await Session.open()
    await s.userPrompt('refactor the parser')
    s.say('are you nearly done?')
    expect(await s.stop('Refactored.')).toContain('are you nearly done?')
    expect(await s.stop('Yes, done.', { stop_hook_active: 'true' })).toContain('still waits for an answer')
    expect(await s.stop('', { stop_hook_active: 'true' })).toBe('')
  })
})

describe('writing to the operator first', () => {
  it.each(['operator', 'human', 'user', 'team', 'Operator'])('send to "%s"', async (to) => {
    const s = await Session.open()
    const sent = s.hubTakes()
    const r = await s.tool('send', { to, text: 'the build is broken' })
    expect(r.text).toContain('Sent to the operator')
    expect(sent).toEqual([
      { target: { kind: 'room', roomId: TEAM_ROOM_ID }, type: 'chat', text: 'the build is broken' },
    ])
  })

  it('ask to the operator', async () => {
    const s = await Session.open()
    const sent = s.hubTakes()
    const r = await s.tool('ask', { to: 'operator', question: 'ship it?', wait_seconds: 0 })
    expect(r.text).toContain('Asked the operator')
    expect(sent[0]).toMatchObject({ type: 'ask', target: { kind: 'room', roomId: TEAM_ROOM_ID } })
  })
})

describe('a hub of version 0.1', () => {
  const oldHub = (s: Session) => {
    s.u.core.mirror.hub = { id: 'h', name: 'office', publicKey: 'k', version: '0.1.0' } as HubInfo
  }

  it('refuses to pass answers on, and the tools say what helps', async () => {
    const s = await Session.open()
    oldHub(s)
    const m = s.say('status?')
    const wake = await s.wake()
    expect(wake).not.toContain('is sent to them')
    const expected =
      'The hub runs Officemates 0.1.0, which cannot pass answers to the operator. Update the hub.'
    expect(await s.tool('reply', { message_id: m.envelope.id, text: 'fine' })).toEqual({
      text: expected,
      isError: true,
    })
    expect((await s.tool('send', { to: 'operator', text: 'fine' })).text).toBe(expected)
    // Nothing is sent that would fail, and the agent is not nagged about it.
    expect(await s.stop('All fine.')).toBe('')
    expect(s.answers).toEqual([])
  })
})
