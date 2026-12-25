import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { actorOf, inWords, type NameOf } from '../../web/src/views/settings/audit-words'

const NAMES: Record<string, string> = { a_1: 'backend', a_2: 'frontend' }
const nameOf: NameOf = (id) => NAMES[id]
const say = (action: string, detail: Record<string, unknown> = {}, target: string | null = null) =>
  inWords({ action, actor: 'operator', target, detail }, nameOf)
const by = (actor: string, action = 'x', detail: Record<string, unknown> = {}) =>
  actorOf({ action, actor, target: null, detail })

describe('activity log', () => {
  it('says what happened', () => {
    expect(say('login.ok', { browser: 'Chrome 141 on macOS', ip: '10.0.0.2' })).toBe(
      'Signed in, Chrome 141 on macOS',
    )
    expect(say('pair.ok', { name: 'studio-imac', status: 'pending' })).toBe('studio-imac asked to join')
    expect(say('pair.ok', { name: 'studio-imac', status: 'approved' })).toBe('studio-imac joined')
    expect(say('device.rename', { from: 'imac', to: 'studio' })).toBe('Renamed imac to studio')
    expect(say('policy.agent_level', { level: 'observe' }, 'a_1')).toBe('Set backend to Observe')
    expect(say('approval.decide', { decision: 'allow', tool: 'Bash', agentId: 'a_1' })).toBe(
      'Allowed Bash for backend',
    )
    expect(say('approval.decide', { decision: 'deny', tool: 'Bash', agentId: 'gone' })).toBe('Denied Bash')
    expect(say('meeting.end', { topic: 'Orders API' })).toBe('Ended the meeting “Orders API”')
    expect(say('session.sign_out_others', { count: 1 })).toBe('Signed out 1 other browser')
    expect(say('device.clear_queue', { messages: 3 })).toBe('Dropped 3 waiting messages')
  })

  it('names the agents a message went to, up to two', () => {
    expect(say('operator.say', { recipients: ['a_1'] })).toBe('Wrote to backend')
    expect(say('operator.say', { recipients: ['a_1', 'a_2'] })).toBe('Wrote to backend and frontend')
    expect(say('operator.say', { recipients: ['a_1', 'a_2', 'a_3'] })).toBe('Wrote to 3 agents')
    expect(say('operator.say', { recipients: ['a_1', 'gone'] })).toBe('Wrote to 2 agents')
    expect(say('operator.say', { recipients: [] })).toBe('Wrote to the office')
  })

  it('counts refusals that repeat', () => {
    expect(say('login.fail', { ip: '10.0.0.9' })).toBe('Refused a sign-in from 10.0.0.9')
    expect(say('login.fail', { ip: '10.0.0.9', repeated: 1 })).toBe('Refused 1 more sign-in from 10.0.0.9')
    expect(say('pair.fail', { ip: '10.0.0.9', repeated: 7 })).toBe(
      'Refused 7 more requests to join from 10.0.0.9',
    )
    expect(say('audit.suppressed', { count: 40 })).toBe('Left out 40 entries of the same kind')
  })

  it('says who did it', () => {
    expect(by('operator')).toBe('You')
    expect(by('cli')).toBe('Command line')
    expect(by('hub')).toBe('Office')
    expect(by('device', 'device.local_policy', { name: 'frankfurt-api' })).toBe('frankfurt-api')
    expect(by('anonymous', 'pair.ok')).toBe('New computer')
    expect(by('anonymous', 'login.fail')).toBe('Unknown browser')
    expect(by('somebody')).toBe('somebody')
  })

  it('shows the code of an entry it does not know, and survives odd details', () => {
    expect(say('future.thing')).toBe('future.thing')
    for (const detail of [{}, { name: 5, from: null, to: [], recipients: 'x', after: null, count: '4' }])
      for (const action of codes()) expect(say(action, detail).length).toBeGreaterThan(3)
  })

  it('has words for every entry the hub writes', () => {
    const silent = codes().filter((c) => say(c) === c)
    expect(silent).toEqual([])
  })
})

/** Every audit code in the source of the hub. */
function codes(): string[] {
  const dir = new URL('../../src/hub/', import.meta.url)
  const found = new Set<string>()
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const src = readFileSync(new URL(f, dir), 'utf8')
    for (const [, code] of src.matchAll(
      /(?:audit|anonAudit\.record)\(\s*(?:[^,'()]+|'[a-z]+'),\s*(?:paused \? )?'([a-z]+(?:\.[a-z_]+)?)'/g,
    ))
      if (code) found.add(code)
    for (const [, code] of src.matchAll(/anonAudit\.record\('([a-z]+\.[a-z_]+)'/g)) if (code) found.add(code)
    for (const [, code] of src.matchAll(/action: '([a-z]+\.[a-z_]+)'/g)) if (code) found.add(code)
  }
  return [...found].sort()
}
