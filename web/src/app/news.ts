// What a screen reader is told as it happens: somebody waits for a decision. Each request is told once. The
// ones that wait already when the page opens are not news: the page says how many there are.

import { nameList } from '../chat/activity'
import { tagName } from '../chat/mentions'
import type { OfficeState } from '../state/reducer'
import { pendingApprovals } from '../state/selectors'
import { Observable } from './observable'

export class ApprovalNews extends Observable<{ id: number; text: string }> {
  /** Null until the page has its data. */
  private known: Set<string> | null = null

  constructor() {
    super({ id: 0, text: '' })
  }

  follow(s: OfficeState): void {
    if (!s.ready) {
      this.known = null
      return
    }
    const waiting = pendingApprovals(s)
    if (!this.known) {
      this.known = new Set(waiting.map((a) => a.approvalId))
      return
    }
    const fresh = waiting.filter((a) => !this.known?.has(a.approvalId))
    if (fresh.length === 0) return
    for (const a of fresh) this.known.add(a.approvalId)
    const agents = [...s.agents.values()]
    const names = agents
      .filter((a) => fresh.some((f) => f.agentId === a.agentId))
      .map((a) => tagName(a, agents))
    const who =
      names.length === 0 ? 'An agent needs' : `${nameList(names)} need${names.length === 1 ? 's' : ''}`
    this.set({ id: this.get().id + 1, text: `${who} your approval` })
  }
}
