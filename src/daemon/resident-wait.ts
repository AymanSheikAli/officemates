import { OfficematesError } from '../shared/errors'
import type { DaemonCore } from './core'
import { TOOL_LIMITS, wakeText } from './format'
import type { Handoff, IpcConn } from './ipc-server'
import type { LocalAgent } from './registry'
import { type InboxMessage, toInboxMessage } from './types'
import { remindIdle } from './wakes'

// `resident.wait`: how a resident's runner gets the next thing for its idle claude process.

export interface ResidentBatch {
  messages: InboxMessage[]
  /** What to write to claude, ready made. */
  text?: string
  wakeId?: string
}

const NOTHING: ResidentBatch = { messages: [] }

function next(core: DaemonCore, agent: LocalAgent): Handoff | undefined {
  const taken = core.takeBatch(agent, 'resident', TOOL_LIMITS, 'tool')
  if (!taken) return remindIdle(core, agent, (text, wakeId) => ({ messages: [], text, wakeId }))
  const wakeId = agent.turns.issueWake(taken.batch.influence, core.influenceOf(taken.batch))
  const text = wakeText(wakeId, taken.batch).replace(
    /^(\[officemates:wake:[0-9a-z]+\]) [^\n]*/,
    '$1 New messages, delivered by Officemates.',
  )
  const messages = taken.batch.included.map((i) => toInboxMessage(i.item))
  return core.handoff({ messages, text, wakeId } satisfies ResidentBatch, taken.delivery, wakeId)
}

export async function residentWait(
  core: DaemonCore,
  agentId: string,
  timeoutMs: number,
  conn: IpcConn,
): Promise<Handoff | ResidentBatch> {
  const agent = core.registry.get(agentId)
  if (!agent) throw new OfficematesError('not_found', `unknown agent ${agentId}`)
  const now = next(core, agent)
  if (now) return now
  return new Promise((resolve) => {
    let done = false
    let remove: (() => void) | undefined
    const finish = (r: Handoff | ResidentBatch) => {
      if (done) return
      done = true
      clearTimeout(timer)
      remove?.()
      conn.signal.removeEventListener('abort', onAbort)
      resolve(r)
    }
    const onAbort = () => finish(NOTHING)
    const timer = setTimeout(() => finish(NOTHING), timeoutMs)
    timer.unref()
    if (conn.signal.aborted) return finish(NOTHING)
    conn.signal.addEventListener('abort', onAbort, { once: true })
    remove = core.addWaiter(agentId, {
      wake: () => {
        if (core.closing || !agent.online) return finish(NOTHING)
        const h = next(core, agent)
        if (h) finish(h)
      },
    })
  })
}
