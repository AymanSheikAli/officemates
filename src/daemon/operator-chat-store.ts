import { existsSync } from 'node:fs'
import { z } from 'zod'
import { readJsonFile, writeJsonAtomic } from '../shared/config'
import { errorMessage } from '../shared/errors'
import type { Logger } from '../shared/log'
import { type OperatorChatSnapshot, OperatorChatSnapshotSchema } from './operator-chat'

// state/operator-chat.json: the operator's unanswered messages per agent. A daemon restart in the middle of a
// turn (`officemates allow`, `officemates config set`, an upgrade) must not cost the operator their answer.

const TTL_MS = 12 * 60 * 60_000

const EntrySchema = z.object({
  sessionId: z.string().max(100).optional(),
  savedAt: z.number(),
  chat: OperatorChatSnapshotSchema,
})
type Entry = z.infer<typeof EntrySchema>

const FileSchema = z.object({ version: z.literal(1), agents: z.record(z.string(), z.unknown()) })

export class OperatorChatStore {
  private readonly agents = new Map<string, Entry>()

  constructor(
    private readonly file: string,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  load(): void {
    this.agents.clear()
    if (!existsSync(this.file)) return
    try {
      for (const [agentId, raw] of Object.entries(FileSchema.parse(readJsonFile(this.file)).agents)) {
        const entry = EntrySchema.safeParse(raw)
        if (entry.success) this.agents.set(agentId, entry.data)
      }
    } catch (e) {
      this.log.warn('operator-chat.json is unreadable; starting without it', { error: errorMessage(e) })
    }
    this.forgetOld()
  }

  /** What was saved for the agent, if it still runs the same conversation. */
  get(agentId: string, sessionId: string | undefined): OperatorChatSnapshot | undefined {
    const entry = this.agents.get(agentId)
    if (!entry) return undefined
    const same = !entry.sessionId || !sessionId || entry.sessionId === sessionId
    return same ? structuredClone(entry.chat) : undefined
  }

  /** `chat` undefined: nothing is owed any more. */
  save(agentId: string, sessionId: string | undefined, chat: OperatorChatSnapshot | undefined): void {
    if (chat) this.agents.set(agentId, { savedAt: this.now(), chat, ...(sessionId ? { sessionId } : {}) })
    else if (!this.agents.delete(agentId)) return
    this.forgetOld()
    try {
      writeJsonAtomic(this.file, { version: 1, agents: Object.fromEntries(this.agents) })
    } catch (e) {
      this.log.warn('cannot write operator-chat.json', { error: errorMessage(e) })
    }
  }

  private forgetOld(): void {
    for (const [id, e] of this.agents) if (this.now() - e.savedAt > TTL_MS) this.agents.delete(id)
  }
}
