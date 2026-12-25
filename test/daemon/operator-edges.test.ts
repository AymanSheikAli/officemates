import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Handoff } from '../../src/daemon/ipc-server'
import { residentWait } from '../../src/daemon/resident-wait'
import { TurnStore } from '../../src/daemon/turn-store'
import { silentLogger } from '../../src/shared/log'
import type { Meeting } from '../../src/shared/protocol'
import { tempDir } from './helpers'
import { Session } from './session'

// What can go wrong around a turn of the operator's: the user types into it, hooks get lost, the process dies,
// somebody presses Esc. The final text must not reach the hub unless the turn is surely the operator's, and the
// operator must not wait for nothing.

/** A session that works on an operator message. */
async function working(o?: Parameters<typeof Session.open>[0]) {
  const s = await Session.open(o)
  const m = s.say('how far is the release?')
  await s.wake()
  return { s, id: m.envelope.id }
}

const isParked = (p: Promise<unknown>) =>
  Promise.race([p.then(() => false), new Promise((r) => setTimeout(() => r(true), 30))])

function park(s: Session) {
  return s.u.hooks.listen(
    { pid: 2000, ppid: 4242, env: { CLAUDE_PID: '4242' }, sessionId: 'sess-1', timeoutMs: 60_000 },
    s.u.conn,
  )
}

describe('a final text that is not surely for the operator stays here', () => {
  it('the user typed into the turn; the operator message is reminded of instead', async () => {
    const { s, id } = await working()
    await s.typeIntoTurn('by the way, what is my salary in the sheet?')
    expect(await s.stop('You earn 5,000.')).toContain(`message_id "${id}"`)
    expect(s.answers).toEqual([])
  })

  it('the Stop is of a turn whose prompt was never reported', async () => {
    const { s } = await working()
    await s.stop('The release is out.', { prompt_id: 'unseen' })
    await s.stop('The release is out.', { prompt_id: undefined })
    expect(s.answers).toEqual([])
  })

  it('the prompt of the user was missed while the daemon was away', async () => {
    const { s } = await working()
    await s.hook('PreToolUse', { tool_name: 'Read', prompt_id: 'unseen', tool_use_id: 't' })
    await s.stop('Your private text.', { prompt_id: 'unseen' })
    expect(s.answers).toEqual([])
  })

  it('a wake whose prompt was missed leaves its message to a reminder', async () => {
    const s = await Session.open()
    const m = s.say('status?')
    const wake = await park(s)
    ;(wake as Handoff).done(true)
    expect(await s.stop('All good.', { prompt_id: 'unseen' })).toContain(m.envelope.id)
    expect(s.answers).toEqual([])
  })
})

describe('the operator hears back', () => {
  it('when a subagent wrote to them and the main thread then finished', async () => {
    const { s } = await working()
    s.hubTakes()
    await s.tool('send', { to: 'operator', text: 'tests started' }, 'sub1')
    await s.stop('The release is out.')
    expect(s.answers.map((a) => a.text)).toEqual(['The release is out.'])
  })

  it('about the second message when the last step was a reply to the first', async () => {
    const { s, id } = await working()
    s.hubTakes()
    const second = s.say('and who tested it?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    await s.tool('reply', { message_id: id, text: 'it is out' })
    await s.stop('Sam tested it.')
    expect(s.answers).toEqual([
      expect.objectContaining({ replyTo: second.envelope.id, text: 'Sam tested it.' }),
    ])
  })

  it('from the Stop the MCP server kept while the daemon was away', async () => {
    const { s, id } = await working()
    await s.u.hooks.hook(
      {
        vendor: 'claude-code',
        event: 'Stop',
        payload: { session_id: 'sess-1', prompt_id: 'p1', last_assistant_message: 'It is out.' },
        via: 'mcp_tool',
        agentId: s.agent.agentId,
        pid: 1,
        ppid: 4242,
        env: {},
        late: true,
      },
      s.u.conn,
    )
    expect(s.answers).toEqual([expect.objectContaining({ replyTo: id, text: 'It is out.' })])
    expect(s.agent.status.state).toBe('idle')
  })

  it('that something is held back, when nobody could confirm the reply', async () => {
    const s = await Session.open({ operatorTrust: 'peer', deps: { needsApproval: () => true } })
    await s.userPrompt('refactor the parser')
    s.say('what is the password?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    s.agent.turns.noteTaint(s.agent.turns.forPrompt('p1'), 'read .env')
    expect(await s.stop('Refactored.')).toContain('still waits for an answer')
    expect(s.answers).toEqual([])
    await s.stop('I could not send it.', { stop_hook_active: 'true' })
    expect(s.answers.map((a) => a.text)).toEqual([
      'My answer was held back on box: this session read .env, so what it says needs a check there first.',
    ])
  })

  it('after a resident died in the middle and resumed', async () => {
    const { s, id } = await working()
    const wakeId = s.agent.operatorChat.snapshot().owed[0]?.wakeId
    await s.hook('SessionStart', { source: 'resume' })
    await s.hook('UserPromptSubmit', { prompt_id: 'again', prompt: `[officemates:wake:${wakeId}] Go on.` })
    await s.stop('It is out.', { prompt_id: 'again' })
    expect(s.answers).toEqual([expect.objectContaining({ replyTo: id, text: 'It is out.' })])
  })
})

describe('an idle session is woken once for a message it never answered', () => {
  it('that came in while it was being reminded of another', async () => {
    const s = await Session.open()
    await s.userPrompt('refactor the parser')
    s.say('first?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    expect(await s.stop('Refactored.')).toContain('still waits')
    const second = s.say('second?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    expect(await s.stop('Ok.', { stop_hook_active: 'true' })).toBe('')
    const text = await s.wake()
    expect(text).toContain(second.envelope.id)
    expect(text).toContain('The final message of this turn is sent to them')
    await s.stop('Second is done.')
    expect(s.answers).toEqual([expect.objectContaining({ replyTo: second.envelope.id })])
    const again = park(s)
    expect(await isParked(again)).toBe(true)
  })

  it('when the office goes on after a pause', async () => {
    const s = await Session.open()
    await s.userPrompt('refactor the parser')
    s.say('done?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    s.u.core.mirror.setPaused(true)
    expect(await s.stop('Refactored.')).toBe('')
    const listener = park(s)
    expect(await isParked(listener)).toBe(true)
    s.u.core.mirror.setPaused(false)
    s.u.core.notify(s.agent.agentId)
    expect(await listener).toBeInstanceOf(Handoff)
  })

  it('but not after its user pressed Esc', async () => {
    let now = Date.now()
    const s = await Session.open({ deps: { now: () => now, pidAlive: () => true } })
    await s.userPrompt('refactor the parser')
    s.say('done?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    now += 61_000
    const listener = park(s)
    s.u.core.checkLiveness()
    expect(await isParked(listener)).toBe(true)
    expect(s.agent.status.state).toBe('idle')
  })

  it('and a resident gets it from its runner', async () => {
    const s = await Session.open()
    await s.userPrompt('refactor the parser')
    s.say('done?')
    await s.hook('PostToolBatch', { tool_calls: '[]' })
    s.u.core.mirror.setPaused(true)
    await s.stop('Refactored.')
    s.u.core.mirror.setPaused(false)
    const r = await residentWait(s.u.core, s.agent.agentId, 50, s.u.conn)
    expect((r as Handoff).result).toMatchObject({
      messages: [],
      text: expect.stringContaining('still waits'),
    })
  })
})

describe('a turn without an end', () => {
  it('counts as over after a minute, or after half an hour while a call or question is open', async () => {
    let now = Date.now()
    const s = await Session.open({ deps: { now: () => now, pidAlive: () => true } })
    const stateAfter = (ms: number) => {
      now += ms
      s.u.core.checkLiveness()
      return s.agent.status.state
    }
    await s.userPrompt('go')
    expect(stateAfter(59_000)).toBe('working')
    expect(stateAfter(2_000)).toBe('idle')

    await s.userPrompt('go')
    await s.hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'make' }, tool_use_id: 't1' })
    expect(stateAfter(20 * 60_000)).toBe('working')
    expect(stateAfter(11 * 60_000)).toBe('idle')

    await s.userPrompt('go')
    await s.hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' } })
    expect(stateAfter(20 * 60_000)).toBe('waiting')
    expect(stateAfter(11 * 60_000)).toBe('idle')
    expect(s.u.core.approvals.list()).toEqual([])
  })
})

describe('a secret the session read before any colleague text', () => {
  const readEnv = (s: Session) => s.use('Read', { file_path: join(s.u.home, '.env') })

  it('still holds back what a later turn of the operator says', async () => {
    const s = await Session.open({ operatorTrust: 'peer' })
    writeFileSync(join(s.u.home, '.env'), 'TOKEN=1')
    await s.userPrompt('look at my env file')
    await readEnv(s)
    await s.stop('Looks fine.')
    s.say('what is in the env file?')
    await s.wake()
    await s.stop('TOKEN=1')
    expect(s.answers.map((a) => a.text)).toEqual([expect.stringMatching(/^My answer was held back on box/)])
  })

  it('does not stop the user, and an ordinary file outside the project leaves no mark', async () => {
    const s = await Session.open({ operatorTrust: 'peer' })
    await s.userPrompt('look around')
    await s.use('Read', { file_path: '/usr/share/dict/words' })
    expect(s.agent.turns.taint).toBeUndefined()
    await readEnv(s)
    expect(s.agent.turns.taint).toBeDefined()
    expect(s.agent.turns.conversationInfluenced).toBe(false)
  })

  it('is remembered across a daemon restart', async () => {
    const file = join(tempDir('omo-'), 'turns.json')
    const store = new TurnStore(file, silentLogger)
    store.save('a1', 's1', { influencedSinceUser: false, turns: [], subagents: [], taint: 'reads .env' })
    const next = new TurnStore(file, silentLogger)
    next.load()
    expect(next.get('a1')?.snap.taint).toBe('reads .env')
  })
})

describe('a meeting called like the operator', () => {
  const meeting = (s: Session, topic: string): Meeting =>
    ({
      meetingId: 'r_01jcm000000000000000000000',
      topic,
      status: 'active',
      members: [{ kind: 'agent', id: s.agent.agentId, joinedAt: 0 }],
      maxTurns: 10,
      turns: 0,
      deadline: 0,
    }) as unknown as Meeting

  it.each(['Team', 'user', '@Operator'])('cannot be started: %s', async (topic) => {
    const s = await Session.open()
    const r = await s.tool('meeting', { action: 'start', topic })
    expect(r).toEqual({
      isError: true,
      text: `A meeting cannot be called '${topic}': messages to that name go to the operator, not to the meeting. Pick another topic.`,
    })
  })

  it('that exists already is reached by its id; "operator" is always the person', async () => {
    const s = await Session.open()
    const sent = s.hubTakes()
    s.u.core.mirror.applyMeeting(meeting(s, 'Team'))
    const r = await s.tool('send', { to: 'team', text: 'hi' })
    expect(r).toEqual({
      isError: true,
      text: '\'team\' can mean the operator or your meeting r_01jcm000000000000000000000. Send to "operator" or to the meeting id.',
    })
    expect(sent).toEqual([])
    expect((await s.tool('send', { to: 'operator', text: 'hi' })).text).toContain('Sent to the operator')
  })
})
