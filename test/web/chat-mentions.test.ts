import { describe, expect, it } from 'vitest'
import type { AgentInfo } from '../../src/shared/protocol'
import {
  audienceOf,
  completeTag,
  findTags,
  isWhole,
  openTag,
  SUGGESTIONS_MAX,
  suggest,
  tagName,
} from '../../web/src/chat/mentions'

function agent(id: string, name: string, machine = 'mac', over: Partial<AgentInfo> = {}): AgentInfo {
  return {
    agentId: id,
    deviceId: `d_${machine}`,
    name,
    handle: `${name}@${machine}`,
    vendor: 'claude-code',
    mode: 'interactive',
    seat: 0,
    level: 'collaborate',
    online: true,
    status: { state: 'idle', since: 0 },
    firstSeenAt: 0,
    lastSeenAt: 0,
    ...over,
  } as AgentInfo
}

const web = agent('a1', 'web')
const api = agent('a2', 'api', 'server')
const api2 = agent('a3', 'api', 'laptop')
const db = agent('a4', 'db.main', 'server', { online: false })
const all = [web, api, api2, db]
const team = { kind: 'team', keep: [] } as const

describe('findTags', () => {
  it('finds a name, a full handle and the whole-office words', () => {
    expect(
      findTags('@web and @api@server, then @everyone', all).map((t) => [t.name, t.ids, t.everyone]),
    ).toEqual([
      ['web', ['a1'], false],
      ['api@server', ['a2'], false],
      ['everyone', [], true],
    ])
  })

  it('leaves the full stop of a sentence out, and keeps one that belongs to the name', () => {
    const [tag] = findTags('Ask @web.', all)
    expect(tag).toMatchObject({ name: 'web', start: 4, end: 8, ids: ['a1'] })
    expect(findTags('Ask @db.main.', all)[0]).toMatchObject({ name: 'db.main', ids: ['a4'] })
  })

  it('is case-insensitive and does not take an email address for a tag', () => {
    expect(findTags('@WEB hello', all)[0]?.ids).toEqual(['a1'])
    expect(findTags('write to sam@web.dev', all)).toEqual([])
  })

  it('reports every agent behind a shared name, and none for an unknown one', () => {
    expect(findTags('@api', all)[0]?.ids).toEqual(['a2', 'a3'])
    expect(findTags('@nobody', all)[0]?.ids).toEqual([])
  })

  it('takes neither code nor package names for tags', () => {
    expect(findTags('run `@web` in ```\n@api@server\n``` with @types/node', all)).toEqual([])
    expect(findTags('`a` @web `b`', all).map((t) => t.start)).toEqual([4])
  })

  it('works in brackets, after punctuation and at the start of a line', () => {
    expect(findTags('(@web)\n@api@laptop,@web', all).map((t) => t.ids)).toEqual([['a1'], ['a3'], ['a1']])
  })
})

describe('audienceOf', () => {
  it('writes to everyone who is online when nobody is tagged', () => {
    expect(audienceOf('hello', team, all)).toEqual({ ids: ['a1', 'a2', 'a3'], everyone: true, problems: [] })
  })

  it('writes only to the tagged agents, offline ones included', () => {
    expect(audienceOf('@web @db.main hi', team, all)).toMatchObject({ ids: ['a1', 'a4'], everyone: false })
  })

  it('keeps the previous selection until somebody is tagged', () => {
    const scope = { kind: 'team', keep: ['a2'] } as const
    expect(audienceOf('and now?', scope, all)).toMatchObject({ ids: ['a2'], everyone: false })
    expect(audienceOf('@web you too', scope, all).ids).toEqual(['a1'])
    expect(audienceOf('@everyone stop', scope, all)).toMatchObject({ everyone: true })
  })

  it('drops a kept agent that is gone and falls back to everyone', () => {
    expect(audienceOf('hi', { kind: 'team', keep: ['gone'] }, all).everyone).toBe(true)
  })

  it('asks which one is meant when a name is shared', () => {
    const a = audienceOf('@api look', team, all)
    expect(a.problems).toEqual([{ name: 'api', ids: ['a2', 'a3'] }])
  })

  it('never turns a tag nobody has into a message for everyone without saying so', () => {
    const a = audienceOf('@nobody look', team, all)
    expect(a.problems).toEqual([{ name: 'nobody', ids: [] }])
  })

  it('always includes the agent whose chat is open', () => {
    expect(audienceOf('hi', { kind: 'agent', agentId: 'a2' }, all).ids).toEqual(['a2'])
    expect(audienceOf('ask @web', { kind: 'agent', agentId: 'a2' }, all).ids).toEqual(['a2', 'a1'])
  })
})

describe('typing a tag', () => {
  it('knows the tag the caret is in', () => {
    expect(openTag('hey @we', 7)).toEqual({ start: 4, query: 'we' })
    expect(openTag('@', 1)).toEqual({ start: 0, query: '' })
    expect(openTag('@api@la', 7)).toEqual({ start: 0, query: 'api@la' })
    expect(openTag('hey @we now', 11)).toBeNull()
    expect(openTag('sam@we', 6)).toBeNull()
  })

  it('completes in place and leaves the caret after one space', () => {
    const tag = openTag('hey @we', 7)
    expect(tag && completeTag('hey @we', 7, tag, 'web')).toEqual({ text: 'hey @web ', caret: 9 })
    const mid = openTag('hey @we there', 7)
    expect(mid && completeTag('hey @we there', 7, mid, 'web')).toEqual({ text: 'hey @web there', caret: 9 })
  })

  it('names an agent in full only when the short name is shared', () => {
    expect(tagName(web, all)).toBe('web')
    expect(tagName(api, all)).toBe('api@server')
  })

  it('offers online agents first and always keeps the whole office in reach', () => {
    const names = suggest('', all).map((s) => (s.kind === 'agent' ? s.tag : 'everyone'))
    expect(names).toEqual(['api@laptop', 'api@server', 'web', 'db.main', 'everyone'])
    const many = Array.from({ length: 30 }, (_, i) => agent(`x${i}`, `e${i}`))
    const list = suggest('e', many)
    expect(list).toHaveLength(SUGGESTIONS_MAX)
    expect(list.at(-1)).toEqual({ kind: 'everyone', count: 30 })
  })

  it('finds an agent by its role', () => {
    const role = [agent('r1', 'one', 'mac', { role: 'Billing service' }), web]
    expect(suggest('bill', role).map((s) => (s.kind === 'agent' ? s.agent.agentId : ''))).toEqual(['r1'])
  })
})

describe('isWhole', () => {
  const dev = agent('b1', 'dev')
  const dev2 = agent('b2', 'dev-2')

  it('knows a name that is typed to its end', () => {
    expect(isWhole('dev', [dev, web])).toBe(true)
    expect(isWhole('DEV', [dev, web])).toBe(true)
    expect(isWhole('dev@mac', [dev, web])).toBe(true)
    expect(isWhole('de', [dev, web])).toBe(false)
    expect(isWhole('', [dev])).toBe(false)
  })

  it('waits while a longer name starts the same way', () => {
    expect(isWhole('dev', [dev, dev2])).toBe(false)
    expect(isWhole('dev-2', [dev, dev2])).toBe(true)
    expect(isWhole('every', [agent('b3', 'every')])).toBe(false)
  })

  it('needs the computer when the name is shared', () => {
    expect(isWhole('api', all)).toBe(false)
    expect(isWhole('api@laptop', all)).toBe(true)
  })

  it('knows the words for everybody', () => {
    expect(isWhole('everyone', all)).toBe(true)
    expect(isWhole('all', all)).toBe(true)
    expect(isWhole('all', [agent('b4', 'allan')])).toBe(false)
  })
})
