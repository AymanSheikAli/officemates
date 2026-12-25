import { describe, expect, it } from 'vitest'
import type { AgentInfo, Approval } from '../../src/shared/protocol'
import { ApprovalNews } from '../../web/src/app/news'
import { initialState, type OfficeState } from '../../web/src/state/reducer'

const agents = new Map(
  [
    ['a1', 'dev', 'mac'],
    ['a2', 'api', 'mac'],
    ['a3', 'api', 'server'],
  ].map(([agentId, name, machine]) => [
    agentId,
    { agentId, name, handle: `${name}@${machine}` } as AgentInfo,
  ]),
) as OfficeState['agents']

/** An office in which these requests (`id:agent`) wait, and `settled` is decided. */
function office(waiting: string[], settled: string[] = []): OfficeState {
  const approval = (key: string, status: Approval['status']): [string, Approval] => {
    const [approvalId = '', agentId = ''] = key.split(':')
    return [approvalId, { approvalId, agentId, status, kind: 'blocking', createdAt: 0 } as Approval]
  }
  return {
    ...initialState(),
    ready: true,
    agents,
    approvals: new Map([
      ...waiting.map((k) => approval(k, 'pending')),
      ...settled.map((k) => approval(k, 'allowed')),
    ]),
  }
}

describe('news about approvals', () => {
  it('tells each new request once, and none that waited when the page opened', () => {
    const news = new ApprovalNews()
    const told: string[] = []
    news.subscribe(() => told.push(news.get().text))
    news.follow(initialState())
    news.follow(office(['p1:a2']))
    expect(told).toEqual([])
    news.follow(office(['p1:a2', 'p2:a1']))
    news.follow(office(['p1:a2', 'p2:a1']))
    news.follow(office(['p1:a2'], ['p2:a1']))
    expect(told).toEqual(['dev needs your approval'])
    // The same agent again is news again.
    news.follow(office(['p1:a2', 'p3:a1'], ['p2:a1']))
    expect(told).toEqual(['dev needs your approval', 'dev needs your approval'])
  })

  it('names the computer when the name is shared, and tells several at once', () => {
    const news = new ApprovalNews()
    news.follow(office([]))
    news.follow(office(['p1:a3']))
    expect(news.get().text).toBe('api@server needs your approval')
    news.follow(office(['p1:a3', 'p2:a1', 'p3:a2']))
    expect(news.get().text).toBe('dev and api@mac need your approval')
  })

  it('starts over after signing in again', () => {
    const news = new ApprovalNews()
    news.follow(office([]))
    news.follow(initialState())
    news.follow(office(['p1:a1']))
    expect(news.get().text).toBe('')
  })
})
