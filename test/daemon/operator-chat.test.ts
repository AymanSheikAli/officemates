import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  finishedTask,
  hubTakesAnswers,
  isOfficeChat,
  OperatorChat,
  OperatorChatSnapshotSchema,
} from '../../src/daemon/operator-chat'
import { OperatorChatStore } from '../../src/daemon/operator-chat-store'
import { silentLogger } from '../../src/shared/log'
import { type Envelope, TEAM_ROOM_ID } from '../../src/shared/protocol'
import { MemoryLogger, tempDir } from './helpers'

const typed = (chat: OperatorChat, promptId: string) => chat.promptStarted(promptId, { automatic: false })
const wakeStarts = (chat: OperatorChat, promptId: string, wakeId: string) =>
  chat.promptStarted(promptId, { wakeId, automatic: true })
const taskEnds = (chat: OperatorChat, promptId: string, task: string) =>
  chat.promptStarted(promptId, { task, automatic: true })
/** The Stop hook of the turn that runs. */
const stop = (chat: OperatorChat, text: string, tasks: string[] = []) =>
  chat.finalText(chat.snapshot().promptId, text, tasks)

/** A session that was idle and got `ids` through a wake, whose turn then started. */
function woken(ids: string[], promptId = 'p1'): OperatorChat {
  const chat = new OperatorChat()
  chat.handedOver(ids, 'w1')
  expect(wakeStarts(chat, promptId, 'w1')).toBe(ids.at(-1))
  return chat
}

describe('the final text of a turn', () => {
  it('answers the message that woke the session', () => {
    const chat = woken(['m1'])
    expect(stop(chat, 'Done.')).toEqual({ replyTo: 'm1', text: 'Done.' })
    expect(chat.unanswered().remind).toEqual([])
  })

  it('answers the newest of several messages and settles the others', () => {
    const chat = woken(['m1', 'm2'])
    chat.handedOver(['m3'])
    expect(stop(chat, 'All three are done.')?.replyTo).toBe('m3')
    expect(chat.unanswered().remind).toEqual([])
  })

  it('stays local in a turn the user started, whatever arrived in it', () => {
    const chat = new OperatorChat()
    typed(chat, 'p1')
    chat.handedOver(['m1'])
    expect(stop(chat, 'Your tests pass.')).toBeUndefined()
    expect(chat.unanswered().remind).toEqual(['m1'])
  })

  it('stays local when Claude Code put the wake into a turn that was running already', () => {
    const chat = new OperatorChat()
    typed(chat, 'p1')
    chat.handedOver(['m1'], 'w1')
    expect(wakeStarts(chat, 'p1', 'w1')).toBeUndefined()
    expect(stop(chat, 'Your tests pass.')).toBeUndefined()
    expect(chat.unanswered().remind).toEqual(['m1'])
  })

  it('does not follow a reply that was the last thing the agent did', () => {
    const chat = woken(['m1'])
    chat.wrote('m1')
    expect(stop(chat, 'I answered the operator.')).toBeUndefined()
    expect(chat.unanswered().remind).toEqual([])
  })

  it('follows a reply when the agent went on working after it', () => {
    const chat = woken(['m1'])
    chat.wrote('m1')
    chat.toolUsed()
    expect(stop(chat, 'It is deployed.')).toEqual({ replyTo: 'm1', text: 'It is deployed.' })
  })

  it('is not sent twice when a hook of the user keeps the turn going', () => {
    const chat = woken(['m1'])
    expect(stop(chat, 'Done.')).toBeDefined()
    expect(stop(chat, 'Done.')).toBeUndefined()
    expect(stop(chat, 'Done, and the linter is happy too.')?.replyTo).toBe('m1')
  })

  it('is about somebody else once their messages kept the turn going', () => {
    const chat = woken(['m1'])
    expect(stop(chat, 'Done.')).toBeDefined()
    chat.continuedForOthers()
    expect(stop(chat, 'Told the colleague.')).toBeUndefined()
  })

  it('leads to a reminder when it is empty', () => {
    const chat = woken(['m1'])
    expect(stop(chat, '')).toBeUndefined()
    expect(chat.unanswered().remind).toEqual(['m1'])
  })

  it('leaves a message whose turn has not started yet to that turn', () => {
    const chat = woken(['m1'])
    chat.handedOver(['m2'], 'w2')
    expect(stop(chat, 'First one done.')?.replyTo).toBe('m1')
    expect(chat.unanswered().remind).toEqual([])
    expect(wakeStarts(chat, 'p2', 'w2')).toBe('m2')
    expect(stop(chat, 'Second one done.')?.replyTo).toBe('m2')
  })
})

describe('who is in the turn', () => {
  it('the user, once they type into it: the text is theirs and the operator still waits', () => {
    const chat = woken(['m1'])
    expect(typed(chat, 'p1')).toBeUndefined()
    expect(stop(chat, 'Here is your private answer.')).toBeUndefined()
    expect(chat.unanswered().remind).toEqual(['m1'])
  })

  it('still the operator, when another wake of theirs or a finished task slips into it', () => {
    const chat = woken(['m1'])
    chat.handedOver(['m2'], 'w2')
    wakeStarts(chat, 'p1', 'w2')
    taskEnds(chat, 'p1', 'b9')
    expect(stop(chat, 'Both done.')?.replyTo).toBe('m2')
  })

  it('nobody knows, when the Stop names another turn or none', () => {
    const chat = woken(['m1'])
    expect(chat.finalText('p2', 'Something else.', [])).toBeUndefined()
    expect(chat.finalText(undefined, 'Something else.', [])).toBeUndefined()
    expect(chat.finalText('p1', 'Done.', [])?.replyTo).toBe('m1')
  })

  it('nobody knows, when its prompt was never reported; a message on its way is reminded of', () => {
    const chat = new OperatorChat()
    chat.handedOver(['m1'], 'w1')
    chat.promptMissed('p7')
    expect(stop(chat, 'Done.')).toBeUndefined()
    expect(chat.unanswered().remind).toEqual(['m1'])
  })

  it('tools of an older turn do not count', () => {
    const chat = woken(['m1'])
    chat.wrote('m1')
    chat.toolUsed('p0')
    expect(stop(chat, 'I answered.')).toBeUndefined()
  })

  it('a subagent does not have the last word', () => {
    const chat = woken(['m1'])
    chat.wrote(undefined, true)
    expect(stop(chat, 'The whole answer.')).toEqual({ replyTo: 'm1', text: 'The whole answer.' })
    const other = woken(['m1', 'm2'])
    other.wrote('m1', true)
    expect(stop(other, 'The whole answer.')?.replyTo).toBe('m2')
  })

  it('a reply to an older message as the last step does not swallow the newer one', () => {
    const chat = woken(['m1'])
    chat.handedOver(['m2'])
    chat.wrote('m1')
    expect(stop(chat, 'And the second is done too.')).toEqual({
      replyTo: 'm2',
      text: 'And the second is done too.',
    })
  })
})

describe('an idle session', () => {
  /** The operator wrote into the user's turn, which then ended while the office was paused. */
  function overdue(): OperatorChat {
    const chat = new OperatorChat()
    typed(chat, 'p1')
    chat.handedOver(['m1'])
    stop(chat, 'Fine.')
    chat.turnEnded()
    return chat
  }

  it('can be reminded once, and that turn answers', () => {
    const chat = overdue()
    expect(chat.overdue()).toEqual(['m1'])
    chat.remindedByWake(['m1'], 'w5')
    expect(chat.overdue()).toEqual([])
    expect(wakeStarts(chat, 'p2', 'w5')).toBe('m1')
    expect(stop(chat, 'Ten minutes.')).toEqual({ replyTo: 'm1', text: 'Ten minutes.' })
  })

  it('is reminded again when the wake was lost, and not when its turn stayed silent', () => {
    const chat = overdue()
    chat.remindedByWake(['m1'], 'w5')
    chat.wakeLost(['m1'])
    expect(chat.overdue()).toEqual(['m1'])
    chat.remindedByWake(['m1'], 'w6')
    wakeStarts(chat, 'p2', 'w6')
    stop(chat, '')
    expect(chat.unanswered()).toEqual({ remind: [], gaveUp: ['m1'] })
    chat.turnEnded()
    expect(chat.overdue()).toEqual([])
  })

  it('is left alone after its user broke the turn off', () => {
    const chat = new OperatorChat()
    typed(chat, 'p1')
    chat.handedOver(['m1'])
    expect(chat.overdue()).toEqual([])
  })
})

describe('reminders', () => {
  it('come once per message', () => {
    const chat = new OperatorChat()
    typed(chat, 'p1')
    chat.handedOver(['m1'])
    chat.reminded(chat.unanswered().remind)
    stop(chat, 'Fine.')
    expect(chat.unanswered().remind).toEqual([])
    typed(chat, 'p2')
    expect(chat.unanswered().remind).toEqual([])
    expect(chat.empty).toBe(true)
  })

  it('stop when the agent replied, wrote or asked something', () => {
    for (const replyTo of ['m2', undefined]) {
      const chat = new OperatorChat()
      typed(chat, 'p1')
      chat.handedOver(['m1', 'm2'])
      chat.wrote(replyTo)
      expect(chat.unanswered().remind).toEqual([])
    }
  })

  it('still come for a message newer than the one that was answered', () => {
    const chat = new OperatorChat()
    typed(chat, 'p1')
    chat.handedOver(['m1'])
    chat.handedOver(['m2'])
    chat.wrote('m1')
    expect(chat.unanswered().remind).toEqual(['m2'])
  })

  it('cover a message whose turn the user broke off', () => {
    const chat = woken(['m1'])
    // Esc: no Stop hook. The user goes on with something else.
    expect(typed(chat, 'p2')).toBeUndefined()
    expect(stop(chat, 'Your answer.')).toBeUndefined()
    expect(chat.unanswered().remind).toEqual(['m1'])
  })

  it('end with the conversation and with time', () => {
    const cleared = new OperatorChat()
    typed(cleared, 'p1')
    cleared.handedOver(['m1'])
    cleared.reset()
    expect(cleared.unanswered().remind).toEqual([])

    let now = 0
    const old = new OperatorChat(() => now)
    old.handedOver(['m1'])
    now = 13 * 60 * 60_000
    typed(old, 'p1')
    expect(old.unanswered().remind).toEqual([])
  })
})

describe('background tasks', () => {
  const taskPrompt = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>'

  it('tells a finished task from a wake and from what a user types', () => {
    expect(finishedTask(taskPrompt)).toBe('b1')
    expect(finishedTask('<task-notification>\n<summary>Stop hook feedback')).toBeUndefined()
    expect(finishedTask('what does <task-id>b1</task-id> mean?')).toBeUndefined()
    expect(finishedTask(undefined)).toBeUndefined()
  })

  it('started for the operator report back to them when they end, once', () => {
    const chat = new OperatorChat()
    chat.processRestarted()
    chat.handedOver(['m1'], 'w1')
    wakeStarts(chat, 'p1', 'w1')
    expect(stop(chat, 'Started the build.', ['b1'])?.replyTo).toBe('m1')
    expect(taskEnds(chat, 'p2', 'b1')).toBe('m1')
    expect(stop(chat, 'The build is green.')).toEqual({ replyTo: 'm1', text: 'The build is green.' })
    expect(taskEnds(chat, 'p3', 'b1')).toBeUndefined()
  })

  it('that ran before the operator wrote stay the business of the user', () => {
    const chat = new OperatorChat()
    chat.processRestarted()
    typed(chat, 'p1')
    stop(chat, 'Started your build.', ['b1'])
    chat.handedOver(['m1'], 'w1')
    wakeStarts(chat, 'p2', 'w1')
    stop(chat, 'Hello operator.', ['b1'])
    expect(taskEnds(chat, 'p3', 'b1')).toBeUndefined()
  })
})

describe('background tasks nobody can place', () => {
  it('belong to the user: the turn before the one of the operator had no Stop', () => {
    const chat = new OperatorChat()
    chat.processRestarted()
    typed(chat, 'p1')
    // Esc after the user's task b1 was started.
    chat.handedOver(['m1'], 'w1')
    wakeStarts(chat, 'p2', 'w1')
    stop(chat, 'Hello operator.', ['b1'])
    expect(taskEnds(chat, 'p3', 'b1')).toBeUndefined()
  })
})

describe('a new process', () => {
  it('that resumes the conversation still owes the answer', () => {
    const chat = woken(['m1'])
    chat.processRestarted()
    // The runner of a resident hands the same wake over once more.
    expect(wakeStarts(chat, 'p2', 'w1')).toBe('m1')
    expect(stop(chat, 'Done.')?.replyTo).toBe('m1')
  })
})

describe('across a daemon restart', () => {
  it('a snapshot carries on in the middle of a turn', () => {
    const before = woken(['m1'])
    before.handedOver(['m2'])
    const snap = OperatorChatSnapshotSchema.parse(JSON.parse(JSON.stringify(before.snapshot())))
    const after = new OperatorChat()
    after.restore(snap)
    expect(stop(after, 'Done.')?.replyTo).toBe('m2')
  })

  it('the store keeps entries per agent and conversation, and forgets old ones', () => {
    const file = join(tempDir('omo-'), 'operator-chat.json')
    let now = 1_000
    const store = new OperatorChatStore(file, silentLogger, () => now)
    store.save('a1', 's1', woken(['m1']).snapshot())
    store.save('a2', 's2', woken(['m2']).snapshot())
    store.save('a2', 's2', undefined)

    const next = new OperatorChatStore(file, silentLogger, () => now)
    next.load()
    expect(next.get('a1', 's1')?.owed.map((o) => o.id)).toEqual(['m1'])
    expect(next.get('a1', 'another conversation')).toBeUndefined()
    expect(next.get('a2', 's2')).toBeUndefined()

    now += 13 * 60 * 60_000
    const late = new OperatorChatStore(file, silentLogger, () => now)
    late.load()
    expect(late.get('a1', 's1')).toBeUndefined()
  })

  it('the store survives a damaged file and a damaged entry', () => {
    const dir = tempDir('omo-')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'operator-chat.json')
    const log = new MemoryLogger()
    writeFileSync(file, '{ not json')
    new OperatorChatStore(file, log).load()
    expect(log.text()).toContain('operator-chat.json is unreadable')

    const store = new OperatorChatStore(file, silentLogger)
    store.save('a1', undefined, woken(['m1']).snapshot())
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { agents: Record<string, unknown> }
    raw.agents.a2 = { savedAt: 'yesterday' }
    writeFileSync(file, JSON.stringify(raw))
    store.load()
    expect(store.get('a1', undefined)).toBeDefined()
    expect(store.get('a2', undefined)).toBeUndefined()
  })
})

describe('what counts as the office chat', () => {
  const env = (from: Envelope['from'], to: Envelope['to']) => ({ from, to }) as Envelope
  const operator = { kind: 'operator', operatorId: 'o_0123456789abcdef' } as const
  const agent = { kind: 'agent', agentId: 'a_0123456789abcdef', deviceId: 'd_0123456789abcdef' } as const

  it('is what the operator writes to agents, not to a meeting', () => {
    expect(isOfficeChat(env(operator, { kind: 'room', roomId: TEAM_ROOM_ID }))).toBe(true)
    expect(isOfficeChat(env(operator, { kind: 'agent', agentId: agent.agentId }))).toBe(true)
    expect(isOfficeChat(env(operator, { kind: 'room', roomId: 'r_01jcm000000000000000000000' }))).toBe(false)
    expect(isOfficeChat(env(agent, { kind: 'room', roomId: TEAM_ROOM_ID }))).toBe(false)
  })

  it('reaches the operator on hubs from 0.2 on', () => {
    expect(hubTakesAnswers('0.1.0')).toBe(false)
    expect(hubTakesAnswers('0.2.0')).toBe(true)
    expect(hubTakesAnswers(undefined)).toBe(true)
  })
})
