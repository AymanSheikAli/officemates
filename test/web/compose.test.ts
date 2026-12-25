import { describe, expect, it } from 'vitest'
import { LIMITS } from '../../src/shared/limits'
import { type AgentInfo, RECIPIENTS_MAX } from '../../src/shared/protocol'
import { obstacle, retag, untag } from '../../web/src/chat/compose'
import type { Audience } from '../../web/src/chat/mentions'

const agent = (agentId: string, name: string, machine = 'mac'): AgentInfo =>
  ({ agentId, name, handle: `${name}@${machine}`, online: true }) as AgentInfo

const team = [
  agent('a_1', 'backend'),
  agent('a_2', 'frontend'),
  agent('a_3', 'review', 'mac'),
  agent('a_4', 'review', 'ci'),
]
const to = (ids: string[], problems: Audience['problems'] = []): Audience =>
  ({ ids, problems }) as unknown as Audience

describe('what stands in the way of sending', () => {
  it('lets a message to somebody through', () => {
    expect(obstacle('hi', to(['a_1']), team)).toBeNull()
    expect(obstacle('hi', null, team)).toBeNull()
  })

  it('names a missing recipient, a text that is too long and too many recipients', () => {
    expect(obstacle('hi', to([]), team)).toEqual({ kind: 'nobody' })
    expect(obstacle('x'.repeat(LIMITS.TEXT_MAX + 3), to(['a_1']), team)).toEqual({
      kind: 'too-long',
      over: 3,
    })
    const many = Array.from({ length: RECIPIENTS_MAX + 1 }, (_, i) => `a_${i}`)
    expect(obstacle('hi', to(many), team)).toEqual({ kind: 'too-many', count: RECIPIENTS_MAX + 1 })
  })

  it('asks which one is meant when several have the name', () => {
    const problem = [{ name: 'review', ids: ['a_3', 'a_4'] }] as unknown as Audience['problems']
    expect(obstacle('@review hi', to([], problem), team)).toEqual({
      kind: 'shared',
      name: 'review',
      ids: ['a_3', 'a_4'],
    })
  })

  it('offers the closest name for one nobody has', () => {
    const problem = [{ name: 'bakend', ids: [] }] as unknown as Audience['problems']
    expect(obstacle('@bakend hi', to([], problem), team)).toEqual({
      kind: 'unknown',
      name: 'bakend',
      closest: 'a_1',
    })
  })
})

describe('changing a tag', () => {
  it('puts another name into every tag that says it', () => {
    expect(retag('@bakend look, @frontend and @bakend', 'bakend', 'backend', team)).toBe(
      '@backend look, @frontend and @backend',
    )
    expect(retag('@review please', 'review', 'review@ci', team)).toBe('@review@ci please')
    expect(retag('mail me@bakend.test', 'bakend', 'backend', team)).toBe('mail me@bakend.test')
  })

  it('takes an agent out but keeps the word', () => {
    expect(untag('@backend and @frontend: hi', 'a_1', team)).toBe('backend and @frontend: hi')
    expect(untag('nothing here', 'a_1', team)).toBe('nothing here')
  })
})
