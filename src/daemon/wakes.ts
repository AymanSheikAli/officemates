import type { HookResult } from '../shared/ipc'
import { OPERATOR_LABEL } from '../shared/operator-name'
import type { DaemonCore } from './core'
import { reminderWakeText, wakeText } from './format'
import { Handoff } from './ipc-server'
import type { LocalAgent } from './registry'

// Turns that start without the user: an idle session is woken for the messages that wait for it, or for a
// message of the operator's that it has read and never answered.

/** What the idle listener of the agent's session answers, if there is a reason to wake it now. */
export function wakeIdle(core: DaemonCore, agent: LocalAgent): Handoff | undefined {
  if (!agent.online || core.closing || !core.canDeliver(agent)) return undefined
  // Quiet for a while is as good as idle: Claude Code runs no hook when its user presses Esc. If the turn is
  // still going after all, Claude Code keeps the wake until the next step or the end of the turn.
  if (agent.busy && core.now() - agent.lastHookAt < core.tunables.busyStaleMs) return undefined
  const wake = (stderr: string): HookResult => ({ exitCode: 2, stderr })
  if (!core.hasPending(agent)) return remindIdle(core, agent, wake)
  const taken = core.fuseTripped(agent) ? undefined : core.takeBatch(agent, 'listen')
  if (!taken) return undefined
  const wakeId = agent.turns.issueWake(taken.batch.influence, core.influenceOf(taken.batch))
  core.log.info('waking an idle session', {
    agentId: agent.agentId,
    messages: taken.batch.included.length,
  })
  return core.handoff(wake(wakeText(wakeId, taken.batch)), taken.delivery, wakeId)
}

/** Starts a turn about the operator's messages that an idle agent was never reminded of. */
export function remindIdle(
  core: DaemonCore,
  agent: LocalAgent,
  result: (text: string, wakeId: string) => unknown,
): Handoff | undefined {
  const chat = agent.operatorChat
  const ids = chat.overdue()
  const first = ids[0]
  if (first === undefined || core.mirror.policy.paused || core.fuseTripped(agent)) return undefined
  // The turn is about what the operator wrote, so it is gated like one that their message starts.
  const wakeId =
    core.operatorTrust() === 'peer'
      ? agent.turns.issueWake(true, { messageId: first, label: OPERATOR_LABEL })
      : agent.turns.issueWake(false)
  chat.remindedByWake(ids, wakeId)
  core.log.info('reminding an idle session of the operator', { agentId: agent.agentId, messages: ids.length })
  return new Handoff(result(reminderWakeText(wakeId, ids), wakeId), (delivered) => {
    if (!delivered) chat.wakeLost(ids)
  })
}
