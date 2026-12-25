import { describe, expect, it } from 'vitest'
import { AGENTS } from '../../src/demo/cast'
import { answerTo, type Here, QUESTIONS } from '../../src/demo/team-chat'

const editing: Here = {
  spec: { project: 'shop-web' },
  status: { state: 'working', activity: { kind: 'edit', label: 'src/Cart.tsx' } },
}
const waiting: Here = {
  spec: { project: 'shop-api' },
  status: { state: 'waiting', activity: { kind: 'bash', label: 'migrate up 1' } },
}

describe('what a simulated agent answers', () => {
  it('tells what it does right now', () => {
    expect(answerTo('@frontend what are you working on?', editing, true)).toBe(
      'I am editing `src/Cart.tsx` in shop-web.',
    )
    expect(answerTo('Status please', { ...editing, status: { state: 'idle' } }, true)).toBe(
      'I have nothing open in shop-web right now.',
    )
    expect(
      answerTo(
        'hello',
        { ...editing, meeting: { topic: 'Orders API', others: ['backend', 'reviewer'] } },
        true,
      ),
    ).toBe('Hi! I am in the meeting "Orders API" with backend and reviewer.')
  })

  it('says whether it is stuck', () => {
    expect(answerTo('Is anybody stuck?', editing, true)).toMatch(/^No, nothing holds me up\./)
    expect(answerTo('Is anybody stuck?', waiting, true)).toBe(
      'Yes. I wait for your approval of `migrate up 1`.',
    )
  })

  it('says that it is simulated when it is given work, once per message', () => {
    expect(answerTo('Add a dark mode', editing, true)).toContain('I am simulated')
    expect(answerTo('Add a dark mode', editing, false)).toBe(
      'Noted. I am editing `src/Cart.tsx` in shop-web.',
    )
  })

  it('asks questions only from agents of the demo', () => {
    const names = AGENTS.map((a) => a.name)
    for (const q of QUESTIONS) expect(names).toContain(q.from)
  })
})
