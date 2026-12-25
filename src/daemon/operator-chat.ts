import { z } from 'zod'
import { type Envelope, TEAM_ROOM_ID } from '../shared/protocol'
import { CHAT_VERSION, isAtLeast } from '../shared/version'

// What an agent still owes the person who runs the office. The operator writes in the office chat and waits
// there for an answer; the agent may never think of the reply tool. This ledger remembers, per agent, which of
// the operator's messages have no answer yet, and says at the end of a turn what to do about them:
//
// - A message that started the turn (it woke the idle session, or a resident got it) is answered by the turn's
//   final text. Only that turn's text goes out, and only while the user has no part in it: what the agent tells
//   its user stays local.
// - Any other message is the agent's to answer with a tool. It is reminded once: before the turn ends, or, when
//   that was not possible, by a wake of its own.
//
// It only keeps books. The hook handlers feed it and act on its answers; nothing here sends or waits.

/** Entries older than this are forgotten: nobody still waits for that answer. */
const OWED_TTL_MS = 12 * 60 * 60_000
const OWED_MAX = 50
const TASKS_MAX = 50

/** The operator wrote this in the office chat. What they write in a meeting is answered in the meeting. */
export function isOfficeChat(env: Envelope): boolean {
  return env.from.kind === 'operator' && (env.to.kind === 'agent' || env.to.roomId === TEAM_ROOM_ID)
}

/** Whether a hub passes answers to the operator. Unknown (not connected yet) counts as yes. */
export function hubTakesAnswers(hubVersion: string | undefined): boolean {
  return hubVersion === undefined || isAtLeast(hubVersion, CHAT_VERSION)
}

/** The background task a prompt reports on, when Claude Code started the turn because that task ended. */
export function finishedTask(prompt: string | undefined): string | undefined {
  return /^\s*<task-notification>\s*<task-id>([\w-]{1,100})<\/task-id>/.exec(prompt ?? '')?.[1]
}

const OwedSchema = z.object({
  id: z.string().max(64),
  at: z.number(),
  /** The wake that carried it. */
  wakeId: z.string().max(40).optional(),
  /** The wake was issued but its turn has not started: the model has not seen the message. */
  asleep: z.literal(true).optional(),
  reminded: z.literal(true).optional(),
})
type Owed = z.infer<typeof OwedSchema>

/** A turn that one of the operator's messages started. */
const OperatorTurnSchema = z.object({
  /** The message its final text answers when no newer one is waiting. */
  about: z.string().max(64),
  /** The last thing the agent did was write to the operator itself. */
  saidItself: z.boolean(),
  /** The final text already sent, when a hook of the user's kept the turn going after it. */
  sent: z.string().optional(),
})
type OperatorTurn = z.infer<typeof OperatorTurnSchema>

/** What a daemon restart in the middle of a turn must not lose. */
export const OperatorChatSnapshotSchema = z.object({
  promptId: z.string().max(200).optional(),
  /** The turn had not ended. */
  running: z.literal(true).optional(),
  owed: z.array(OwedSchema).max(OWED_MAX),
  turn: OperatorTurnSchema.optional(),
  /** Background tasks that were running at the last Stop. */
  tasks: z.array(z.string()).max(TASKS_MAX).optional(),
  /** Tasks started in a turn of the operator's, and the message it was about. */
  followUps: z.array(z.tuple([z.string(), z.string()])).max(TASKS_MAX),
})
export type OperatorChatSnapshot = z.infer<typeof OperatorChatSnapshotSchema>

/** What is known about where a prompt comes from. */
export interface PromptSource {
  /** The marker of the wake it carries. */
  wakeId?: string | undefined
  /** The background task whose end it reports. */
  task?: string | undefined
  /** Claude Code wrote it, not the user. */
  automatic: boolean
}

export class OperatorChat {
  /** In the order the messages were handed over. */
  private owed: Owed[] = []
  private promptId: string | undefined
  /** The turn of `promptId` has not ended, as far as the hooks tell. After Esc or an API error it stays so. */
  private running = false
  private turn: OperatorTurn | undefined
  /** The turn goes on only because of our own reminder. */
  private reminding = false
  /** What ran in the background when the last turn ended. undefined when nobody knows. */
  private tasks: Set<string> | undefined
  private readonly followUps = new Map<string, string>()
  /** Called when something changed that a daemon restart must not lose. */
  onChange: (() => void) | undefined

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * The operator's messages reached the agent: through a wake (its marker id), whose turn is still to start, or
   * inside the running turn. Called once the hand-over is certain.
   */
  handedOver(ids: readonly string[], wakeId?: string): void {
    if (ids.length === 0) return
    this.owe(ids, wakeId ? { wakeId, asleep: true } : {})
    this.onChange?.()
  }

  // ---------- turns ----------

  /**
   * A prompt was submitted. Returns the message its final text will answer, if the operator started this turn.
   *
   * Claude Code puts a prompt that comes while a turn is running into that turn, under the same prompt id. A wake
   * that lands in the user's turn does not make it the operator's. And once the user has typed something into the
   * operator's turn, its final text is for the user: the operator's message goes back to the unanswered ones.
   */
  promptStarted(promptId: string, source: PromptSource): string | undefined {
    const { wakeId, task } = source
    this.owed = this.owed.filter((o) => this.now() - o.at <= OWED_TTL_MS)
    const woken = wakeId ? this.owed.filter((o) => o.wakeId === wakeId) : []
    for (const o of woken) delete o.asleep
    if (promptId === this.promptId) {
      this.running = true
      if (!source.automatic && woken.length === 0) this.turn = undefined
    } else {
      this.newTurn(promptId)
      const about = woken.at(-1)?.id ?? this.followUp(task)
      if (about) this.turn = { about, saidItself: false }
    }
    this.onChange?.()
    return this.turn?.about
  }

  /**
   * A hook came from a turn whose prompt was never reported (the daemon was away, or the hook timed out). Nobody
   * can say who started it, so nothing it says is sent. A wake still under way probably did: its messages are
   * the agent's to answer.
   */
  promptMissed(promptId: string): void {
    if (promptId === this.promptId) return
    this.newTurn(promptId)
    for (const o of this.owed) delete o.asleep
    this.onChange?.()
  }

  /** The agent used some other tool: whatever it told the operator before is no longer its last word. */
  toolUsed(promptId = this.promptId): void {
    if (!this.turn?.saidItself || promptId !== this.promptId) return
    this.turn.saidItself = false
    this.onChange?.()
  }

  /**
   * The agent wrote to the operator with a tool. A reply answers its message and everything before it; a
   * message or question without one answers what was waiting. A subagent only settles what it replies to: its
   * words are not the last ones of the turn.
   */
  wrote(replyTo?: string, bySubagent = false): void {
    if (this.turn && !bySubagent) this.turn.saidItself = true
    const all = bySubagent ? 0 : this.owed.length
    const upTo = replyTo === undefined ? all : this.owed.findIndex((o) => o.id === replyTo) + 1
    this.owed = this.owed.filter((o, i) => i >= upTo || o.asleep)
    this.onChange?.()
  }

  /**
   * The main thread stopped with `text`, while `tasks` still run in the background. Returns the answer to send,
   * if this turn was the operator's: to the newest message that has none. A Stop that does not say which turn it
   * ends, or names an older one, sends nothing.
   */
  finalText(
    promptId: string | undefined,
    text: string,
    tasks: readonly string[],
  ): { replyTo: string; text: string } | undefined {
    if (promptId !== undefined && !this.isCurrent(promptId)) return undefined
    const turn = promptId === undefined ? undefined : this.turn
    const before = this.tasks
    this.tasks = new Set(tasks.slice(0, TASKS_MAX))
    const answer = turn && this.answerOf(turn, text)
    if (turn && before)
      this.follow(
        tasks.filter((t) => !before.has(t)),
        turn.about,
      )
    this.onChange?.()
    return answer
  }

  private answerOf(turn: OperatorTurn, text: string): { replyTo: string; text: string } | undefined {
    const waiting = this.waiting()
    turn.about = waiting.at(-1)?.id ?? turn.about
    // It has just said it with a tool, and nothing came in since.
    if (turn.saidItself && waiting.length === 0) return undefined
    if (text === '' || text === turn.sent) return undefined
    turn.sent = text
    this.owed = this.owed.filter((o) => o.asleep)
    return { replyTo: turn.about, text }
  }

  /** The operator hears back once more when what was started for them is done. */
  private follow(tasks: readonly string[], about: string): void {
    for (const t of tasks) this.followUps.set(t, about)
    for (const t of [...this.followUps.keys()].slice(0, -TASKS_MAX)) this.followUps.delete(t)
  }

  /** The message a finished task was started for. The operator waits for its outcome from now on. */
  private followUp(task: string | undefined): string | undefined {
    const about = task ? this.followUps.get(task) : undefined
    if (!task || !about) return undefined
    this.followUps.delete(task)
    this.owe([about], {})
    return about
  }

  /** The turn goes on because other people's messages were handed to it: its next text is about those. */
  continuedForOthers(): void {
    this.turn = undefined
    this.onChange?.()
  }

  isCurrent(promptId: string | undefined): boolean {
    return promptId !== undefined && promptId === this.promptId
  }

  /** Nothing keeps the turn going any more. */
  turnEnded(): void {
    this.running = false
    this.onChange?.()
  }

  private newTurn(promptId: string): void {
    // After a turn without a Stop, what it left running in the background is unknown.
    if (this.running) this.tasks = undefined
    this.promptId = promptId
    this.running = true
    this.reminding = false
    this.turn = undefined
  }

  // ---------- reminders ----------

  /**
   * The turn is about to end. `remind`: messages the agent has to be told about first; none while it stops after
   * our own reminder. `gaveUp`: messages it was reminded of and still did not answer. They are forgotten now.
   */
  unanswered(): { remind: string[]; gaveUp: string[] } {
    const waiting = this.waiting()
    const ids = (reminded: boolean) =>
      waiting.filter((o) => (o.reminded ?? false) === reminded).map((o) => o.id)
    const result = { remind: this.reminding ? [] : ids(false), gaveUp: ids(true) }
    this.reminding = false
    if (result.gaveUp.length > 0) this.owed = this.owed.filter((o) => o.asleep || !o.reminded)
    this.onChange?.()
    return result
  }

  reminded(ids: readonly string[]): void {
    this.reminding = true
    for (const o of this.owed) if (ids.includes(o.id)) o.reminded = true
    this.onChange?.()
  }

  /**
   * Messages an idle agent was never reminded of: they came in during the reminder of another one, or the office
   * was paused when the turn ended. After a turn that did not end by itself there are none: the user stopped it,
   * and it does not start again behind their back.
   */
  overdue(): string[] {
    if (this.running) return []
    return this.waiting()
      .filter((o) => !o.reminded)
      .map((o) => o.id)
  }

  /** A wake with a reminder is on its way. Its turn is the operator's, like that of any message of theirs. */
  remindedByWake(ids: readonly string[], wakeId: string): void {
    this.owe(ids, { wakeId, asleep: true, reminded: true })
    this.onChange?.()
  }

  /** It never arrived. */
  wakeLost(ids: readonly string[]): void {
    this.owe(ids, {})
    this.onChange?.()
  }

  // ---------- conversations ----------

  /** Another conversation. A wake still under way lands in the new one. */
  reset(): void {
    this.owed = this.owed.filter((o) => o.asleep)
    this.processRestarted()
  }

  /**
   * The same conversation goes on in a new process. The model still has the messages in its context, and a
   * resident gets the one it was working on once more. What ran in the background is gone.
   */
  processRestarted(): void {
    this.promptId = undefined
    this.running = false
    this.turn = undefined
    this.reminding = false
    this.followUps.clear()
    this.tasks = new Set()
    this.onChange?.()
  }

  private owe(ids: readonly string[], how: Omit<Owed, 'id' | 'at'>): void {
    this.owed = this.owed.filter((o) => !ids.includes(o.id))
    for (const id of ids) this.owed.push({ id, at: this.now(), ...how })
    this.owed = this.owed.slice(-OWED_MAX)
  }

  private waiting(): Owed[] {
    return this.owed.filter((o) => !o.asleep)
  }

  // ---------- across a daemon restart ----------

  get empty(): boolean {
    return this.owed.length === 0 && !this.turn && this.followUps.size === 0
  }

  snapshot(): OperatorChatSnapshot {
    return {
      ...(this.promptId ? { promptId: this.promptId } : {}),
      ...(this.running ? { running: true } : {}),
      owed: this.owed,
      ...(this.turn ? { turn: this.turn } : {}),
      ...(this.tasks ? { tasks: [...this.tasks] } : {}),
      followUps: [...this.followUps],
    }
  }

  restore(snap: OperatorChatSnapshot): void {
    this.promptId = snap.promptId
    this.running = snap.running ?? false
    this.owed = snap.owed
    this.turn = snap.turn
    this.tasks = snap.tasks ? new Set(snap.tasks) : undefined
    this.followUps.clear()
    for (const [task, id] of snap.followUps) this.followUps.set(task, id)
  }
}
