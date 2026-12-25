import { errorMessage } from '../shared/errors'
import type { Logger } from '../shared/log'
import { type Activity, type AgentStatus, type ArtifactRef, TEAM_ROOM_ID } from '../shared/protocol'
import type { AgentName, AgentSpec } from './cast'
import type { Rng } from './rng'
import type { DeliverFrame, SendResult, SimAgent } from './sim'
import { isAborted } from './time'

/** What the simulated agents write to the person: answers, a file after a meeting, now and then a question. */

/** What an agent can say about itself at this moment. */
export interface Here {
  spec: Pick<AgentSpec, 'project'>
  status: Pick<AgentStatus, 'state' | 'activity' | 'note'>
  /** The meeting it sits in, and who else does. */
  meeting?: { topic: string; others: readonly string[] } | undefined
}

const HELLO = /^(hi|hey|hello|good (morning|afternoon|evening))\b/i
const THANKS = /^(thanks|thank you|thx|great|perfect|nice)\b/i
const STUCK = /\b(stuck|blocked|waiting|problems?)\b/i
const STATUS = /\?|\b(status|update|progress|summary|doing|working on)\b/i

const list = (names: readonly string[]): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

function doing(activity: Activity, project: string): string {
  const { label } = activity
  switch (activity.kind) {
    case 'edit':
      return `I am editing \`${label}\` in ${project}.`
    case 'bash':
      return `I am running \`${label}\` in ${project}.`
    case 'read':
      return `I am reading \`${label}\` in ${project}.`
    case 'search':
      return `I am searching ${project} for \`${label}\`.`
    case 'web':
      return `I am reading up on ${label}.`
    case 'tool':
      return `I am using \`${label}\`.`
    case 'message':
    case 'think':
      return `I am busy with this: ${label}.`
  }
}

export function rightNow({ spec, status, meeting }: Here): string {
  if (meeting) return `I am in the meeting "${meeting.topic}" with ${list(meeting.others)}.`
  if (status.state === 'waiting' && status.activity)
    return `I wait for your approval of \`${status.activity.label}\`.`
  if (status.state === 'working' && status.activity) return doing(status.activity, spec.project)
  return `I have nothing open in ${spec.project} right now.`
}

/** One answer to what the person wrote. `first`: of several agents asked at once, the one that says most. */
export function answerTo(text: string, here: Here, first: boolean): string {
  const said = text.replace(/@\S+/g, ' ').trim()
  if (THANKS.test(said)) return 'You are welcome.'
  if (STUCK.test(said))
    return here.status.state === 'waiting'
      ? `Yes. ${rightNow(here)}`
      : `No, nothing holds me up. ${rightNow(here)}`
  if (HELLO.test(said)) return `Hi! ${rightNow(here)}`
  if (STATUS.test(said)) return rightNow(here)
  if (!first) return `Noted. ${rightNow(here)}`
  return `Noted. I am simulated, so in this demo it ends here. An agent of your own would start on it in ${here.spec.project} now and write the result here.`
}

interface Question {
  from: AgentName
  text: string
}

export const QUESTIONS: readonly Question[] = [
  {
    from: 'designer',
    text: 'I have two drafts for the empty order list: one with a picture, one with text only. Which one do you want?',
  },
  {
    from: 'reviewer',
    text: 'Three pull requests are approved and green. Shall they go into the release today?',
  },
  {
    from: 'frontend',
    text: 'The API returns prices with and without tax. Which one should the cart show first?',
  },
  {
    from: 'db-migrator',
    text: 'The backfill on production takes about 40 minutes. Shall I plan it for 02:00 UTC tonight?',
  },
  {
    from: 'backend',
    text: 'The old order endpoint has two users left. May I write to them that it goes away in March?',
  },
]

export interface OfficeView {
  agent(name: AgentName): SimAgent
  byId(agentId: string): SimAgent | undefined
  meetingOf(name: AgentName): Here['meeting']
  /** Sends, and tries again when the hub asks to slow down. */
  send(sender: SimAgent, env: ReturnType<SimAgent['envelope']>): Promise<SendResult>
  setStatus(name: AgentName, state: AgentStatus['state'], activity?: Activity, note?: string): void
  /** Waits while the office is paused. */
  gate(): Promise<void>
  /** Scaled time. */
  wait(minMs: number, maxMs: number): Promise<void>
}

export class TeamChat {
  private readonly seen = new Set<string>()
  private readonly questions: Question[]
  /** The question that still waits for the person. */
  private open: { id: string; from: AgentName } | undefined

  constructor(
    private readonly office: OfficeView,
    rng: Rng,
    private readonly log: Logger,
  ) {
    this.questions = rng.shuffle(QUESTIONS)
  }

  /** Something from the person reached a machine. Every machine gets its own copy for its own agents. */
  deliver(frame: DeliverFrame): void {
    const { envelope } = frame
    const mine = (frame.recipients ?? []).filter((id) => !this.seen.has(`${envelope.id}:${id}`))
    for (const [i, id] of mine.entries()) {
      this.seen.add(`${envelope.id}:${id}`)
      const agent = this.office.byId(id)
      if (!agent) continue
      this.answer(agent, frame, i).catch((e) => {
        if (!isAborted(e)) this.log.debug('no answer to the operator', { error: errorMessage(e) })
      })
    }
  }

  private async answer(agent: SimAgent, frame: DeliverFrame, nth: number): Promise<void> {
    const { name } = agent.spec
    const { envelope, ui } = frame
    const settles = this.open?.from === name
    if (settles) this.open = undefined
    const text = settles
      ? 'Thank you, I go on with that.'
      : answerTo(
          envelope.text,
          { spec: agent.spec, status: agent.currentStatus, meeting: this.office.meetingOf(name) },
          ui.toLabel === undefined,
        )
    await this.office.wait(500 + nth * 900, 1_200 + nth * 1_200)
    const before = agent.currentStatus
    const writing: Activity = { kind: 'message', label: 'answering you' }
    if (before.state !== 'waiting') this.office.setStatus(name, 'working', writing)
    await this.office.wait(1_200, 2_400)
    await this.write(name, 'answer', text, { replyTo: envelope.id })
    // The story may have given it something else to do in the meantime.
    if (agent.currentStatus.activity?.label === writing.label)
      this.office.setStatus(name, before.state, before.activity, before.note)
  }

  /** The host of a meeting hands over the file it ended with. */
  async handOver(host: AgentName, topic: string, file: ArtifactRef): Promise<void> {
    await this.office.wait(1_500, 3_000)
    await this.write(host, 'artifact', `The result of "${topic}" is ready to look at.`, { artifact: file })
  }

  /** Asks the person something, unless a question is still open. */
  async askNext(): Promise<void> {
    const next = this.open ? undefined : this.questions.shift()
    if (!next) return
    this.questions.push(next)
    const id = await this.write(next.from, 'ask', next.text)
    this.open = { id, from: next.from }
  }

  private async write(
    from: AgentName,
    type: 'ask' | 'answer' | 'artifact',
    text: string,
    extra: { replyTo?: string; artifact?: ArtifactRef } = {},
  ): Promise<string> {
    await this.office.gate()
    const agent = this.office.agent(from)
    const env = agent.envelope({ kind: 'room', roomId: TEAM_ROOM_ID }, type, text, extra)
    await this.office.send(agent, env)
    return env.id
  }
}
