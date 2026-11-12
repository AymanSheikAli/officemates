import { describe, expect, it } from 'vitest'
import { TurnTracker } from '../../src/daemon/turns'

const wakePrompt = (id: string) =>
  `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": [officemates:wake:${id}] Not an error: ...\n</system-reminder>`

describe('turn origin', () => {
  it('a typed prompt starts a user turn that the gate ignores', () => {
    const t = new TurnTracker()
    const turn = t.startTurn('p1', 'please refactor the parser')
    expect(turn.origin).toBe('user')
    expect(turn.peerInfluenced).toBe(false)
    expect(TurnTracker.gated(turn)).toBe(false)
  })

  it('a prompt carrying our wake marker is peer-originated', () => {
    const t = new TurnTracker()
    const id = t.issueWake(true, { messageId: 'm_1', label: 'frontend@mac' })
    const turn = t.startTurn('p2', wakePrompt(id))
    expect(turn.origin).toBe('peer')
    expect(turn.peerInfluenced).toBe(true)
    expect(turn.triggeredByLabel).toBe('frontend@mac')
    expect(TurnTracker.gated(turn)).toBe(true)
    expect(t.peerChain).toBe(1)
  })

  it('a wake id works once and unknown ids are ignored', () => {
    // A used or unknown marker never makes a peer-originated turn. The prompt is still one Claude Code
    // wrote itself (a task notification), so it is not the user's either: earlier influence carries over.
    const t = new TurnTracker()
    const id = t.issueWake(true)
    expect(t.startTurn('p1', wakePrompt(id)).origin).toBe('peer')
    const again = t.startTurn('p2', wakePrompt(id))
    expect(again.origin).toBe('none')
    expect(again.peerInfluenced).toBe(true)
    const fresh = new TurnTracker()
    const unknown = fresh.startTurn('p3', wakePrompt('zzzzzzzzzzzz'))
    expect(unknown.origin).toBe('none')
    expect(TurnTracker.gated(unknown)).toBe(false)
  })

  it('operator-only wakes (trusted as the user) start ungated operator turns', () => {
    const t = new TurnTracker()
    const id = t.issueWake(false)
    const turn = t.startTurn('p1', wakePrompt(id))
    expect(turn.origin).toBe('operator')
    expect(TurnTracker.gated(turn)).toBe(false)
  })

  it('mid-turn injection makes a user turn peer-influenced, keeping the first trigger', () => {
    const t = new TurnTracker()
    t.startTurn('p1', 'fix the bug')
    t.markInfluenced('p1', { messageId: 'm_a', label: 'a@x' })
    const turn = t.markInfluenced('p1', { messageId: 'm_b', label: 'b@y' })
    expect(turn.origin).toBe('user')
    expect(turn.peerInfluenced).toBe(true)
    expect(turn.triggeredBy).toBe('m_a')
    expect(TurnTracker.gated(t.forPrompt('p1'))).toBe(true)
  })

  it('a turn without a UserPromptSubmit inherits influence since the last user prompt', () => {
    const t = new TurnTracker()
    t.startTurn('p1', 'go')
    expect(TurnTracker.gated(t.forPrompt('p-unknown'))).toBe(false)
    t.markInfluenced('p1', { messageId: 'm_a', label: 'a@x' })
    const inherited = t.forPrompt('p-later')
    expect(inherited.origin).toBe('none')
    expect(inherited.peerInfluenced).toBe(true)
    expect(inherited.triggeredByLabel).toBe('a@x')
    t.startTurn('p2', 'a new user prompt')
    expect(TurnTracker.gated(t.forPrompt('p-after-user'))).toBe(false)
  })

  it('residents treat every turn as peer-originated', () => {
    const t = new TurnTracker()
    const turn = t.startTurn('p1', 'Messages from colleagues...', { resident: true })
    expect(turn.origin).toBe('peer')
    expect(TurnTracker.gated(turn)).toBe(true)
  })

  it('counts consecutive automatic turns for the idle fuse; a user prompt resets it', () => {
    const t = new TurnTracker()
    for (let i = 0; i < 3; i++) t.startTurn(`w${i}`, wakePrompt(t.issueWake(true)))
    t.noteContinuation()
    expect(t.peerChain).toBe(4)
    t.startTurn('u', 'hello')
    expect(t.peerChain).toBe(0)
  })

  it('expires old wakes', () => {
    let now = 1_000_000
    const t = new TurnTracker(() => now)
    const id = t.issueWake(true)
    now += 31 * 60_000
    const turn = t.startTurn('p', wakePrompt(id))
    expect(turn.origin).toBe('none')
    expect(TurnTracker.gated(turn)).toBe(false)
  })

  it('reset forgets turns (new conversation after /clear)', () => {
    const t = new TurnTracker()
    t.startTurn('p1', 'x')
    t.markInfluenced('p1', { messageId: 'm', label: 'l' })
    t.reset()
    expect(TurnTracker.gated(t.forPrompt('p1'))).toBe(false)
  })
})
