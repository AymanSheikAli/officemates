// Under the chat: which agents still owe the person an answer, and what is going on with each. Pure.

import type { AgentInfo, MachineInfo, UiMessage } from '../../../src/shared/protocol'
import { LINK_PLATFORM } from '../../../src/shared/protocol'
import { CHAT_VERSION, isAtLeast } from '../../../src/shared/version'
import { describeActivity, presenceOf } from './activity'
import type { ChatView } from './views'

export type WaitState =
  | 'working'
  | 'coming'
  | 'approval'
  | 'asleep'
  | 'silent'
  | 'stopped'
  | 'offline'
  | 'old'

export interface Waiting {
  agentId: string
  state: WaitState
  /** What the line says after the agent's name. */
  text: string
}

export interface WaitingInput {
  view: ChatView
  /** The team chat, in order. */
  messages: readonly UiMessage[]
  agents: ReadonlyMap<string, AgentInfo>
  machines: ReadonlyMap<string, MachineInfo>
  needsApproval(agentId: string): boolean
  now: number
}

/** An idle session that has not taken a message by now is not going to notice it on its own. */
export const WAKE_MS = 15_000
/** Time for an answer to arrive after a turn ended. */
const SETTLE_MS = 20_000
/** Nobody is still waiting for an answer to something this old. */
const FORGET_MS = 12 * 60 * 60_000
/** How far back an unanswered message is looked for. */
const LOOK_BACK = 200

export function waitingFor(input: WaitingInput): Waiting[] {
  const { view, now } = input
  if (view.kind !== 'team' && view.kind !== 'agent') return []
  const out: Waiting[] = []
  for (const [agentId, m] of unanswered(input.messages, now)) {
    if (view.kind === 'agent' && view.id !== agentId) continue
    const agent = input.agents.get(agentId)
    if (!agent) continue
    const line = lineFor(input, agent, m)
    if (line) out.push({ agentId, ...line })
  }
  return out
}

/** "Running npm test" as the end of a sentence: "running npm test". */
const inSentence = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1)

/** Per agent the newest message from the person that nothing came back for. Oldest first. */
function unanswered(messages: readonly UiMessage[], now: number): Map<string, UiMessage> {
  const answered = new Set<string>()
  const found = new Map<string, UiMessage>()
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - LOOK_BACK); i--) {
    const m = messages[i] as UiMessage
    if (m.from.kind === 'agent') answered.add(m.from.agentId)
    if (m.from.kind !== 'operator' || !m.recipients) continue
    if (now - m.ts > FORGET_MS) break
    for (const r of m.recipients)
      if (!answered.has(r.agentId) && !found.has(r.agentId)) found.set(r.agentId, m)
  }
  return new Map([...found].reverse())
}

function lineFor(input: WaitingInput, agent: AgentInfo, m: UiMessage): Omit<Waiting, 'agentId'> | null {
  const machine = input.machines.get(agent.deviceId)
  const linked = machine?.platform === LINK_PLATFORM
  if (machine && !linked && !isAtLeast(machine.version, CHAT_VERSION))
    return {
      state: 'old',
      text: `gets your messages but cannot answer here: ${machine.name} runs Officemates ${machine.version}`,
    }
  const reached = m.recipients?.find((r) => r.agentId === agent.agentId)?.state ?? 'queued'
  const presence = presenceOf(agent)
  const waited = input.now - m.ts
  if (reached === 'queued') {
    if (presence === 'offline') return { state: 'offline', text: 'is offline and gets this when it is back' }
    return waited < WAKE_MS ? null : { state: 'coming', text: 'has not received this yet' }
  }
  if (input.needsApproval(agent.agentId)) return { state: 'approval', text: 'is waiting for your approval' }
  if (reached === 'delivered') {
    if (presence === 'offline') return { state: 'offline', text: 'is offline and gets this when it is back' }
    if (presence === 'working') return { state: 'working', text: 'is busy and reads this at its next step' }
    if (waited < WAKE_MS) return null
    return linked
      ? { state: 'asleep', text: 'reads messages only while it is listening. Tell it: join the office' }
      : {
          state: 'asleep',
          text: `has not picked this up. Type anything in its window${machine ? ` on ${machine.name}` : ''} to wake it`,
        }
  }
  if (presence === 'offline') return { state: 'stopped', text: 'went offline before it answered' }
  if (presence === 'working') {
    const doing = agent.status.activity ? inSentence(describeActivity(agent.status.activity)) : null
    return { state: 'working', text: doing ? `is working: ${doing}` : 'is working' }
  }
  if (agent.status.note) return { state: 'stopped', text: `stopped: ${agent.status.note}` }
  if (presence === 'waiting') return { state: 'coming', text: 'is waiting for something on its computer' }
  // It read the message and is idle. The answer is usually on its way; if not, say so.
  const idleFor = input.now - Math.max(agent.status.since, m.ts)
  return idleFor < SETTLE_MS ? null : { state: 'silent', text: 'read this and has not answered' }
}
