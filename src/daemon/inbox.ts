import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { ID_PATTERNS } from '../shared/ids'
import type { Logger } from '../shared/log'
import { EnvelopeSchema } from '../shared/protocol'
import type { DropNote } from './format'
import { FINAL_STATES, type InboxItem, type ItemState } from './types'

// Per-agent inbox and delivery ledger, persisted as JSONL under state/inbox/<agentId>.jsonl.
// Each message is shown to the model exactly once: a delivery path takes pending items (inflight), hands
// the output to Claude Code, then commits (delivered/partial) or rolls back (pending). The hub is acked
// only when every local copy of a message reached a final state.

export interface InboxStoreOptions {
  dir: string
  log: Logger
  now: () => number
  onAck: (ids: string[]) => void
  maxPending?: number
  retainFinal?: number
  retainMs?: number
}

type LogLine =
  | { op: 'add'; item: InboxItem }
  | { op: 'state'; ids: string[]; state: ItemState; at: number; via?: string }

export class AgentInbox {
  private items: InboxItem[] = []
  private readonly byId = new Map<string, InboxItem>()
  private nextSeq = 1
  private lines = 0

  constructor(
    readonly agentId: string,
    private readonly file: string,
  ) {}

  has(id: string): boolean {
    return this.byId.has(id)
  }

  get(id: string): InboxItem | undefined {
    return this.byId.get(id)
  }

  all(): readonly InboxItem[] {
    return this.items
  }

  pending(): InboxItem[] {
    return this.items.filter((i) => i.state === 'pending')
  }

  /** What the inbox tool returns without a cursor: never shown, or shown cut. */
  unread(): InboxItem[] {
    return this.items.filter((i) => i.state === 'pending' || i.state === 'partial')
  }

  /** Everything after a cursor that the model may read again (not dropped, not consumed by an ask). */
  after(cursor: number): InboxItem[] {
    return this.items.filter(
      (i) => i.seq > cursor && i.state !== 'dropped' && i.state !== 'consumed' && i.state !== 'inflight',
    )
  }

  counts(): { pending: number; total: number } {
    let pending = 0
    for (const i of this.items) if (i.state === 'pending') pending++
    return { pending, total: this.items.length }
  }

  // ---------- persistence (used by the store) ----------

  load(log: Logger): void {
    if (!existsSync(this.file)) return
    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (e) {
      log.warn('cannot read inbox', {
        agentId: this.agentId,
        error: e instanceof Error ? e.message : String(e),
      })
      return
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      this.lines++
      let rec: LogLine
      try {
        rec = JSON.parse(line) as LogLine
      } catch {
        continue
      }
      if (rec.op === 'add') {
        const item = sanitizeItem(rec.item)
        if (!item || this.byId.has(item.envelope.id)) continue
        if (item.state === 'inflight') item.state = 'pending'
        this.items.push(item)
        this.byId.set(item.envelope.id, item)
        this.nextSeq = Math.max(this.nextSeq, item.seq + 1)
      } else if (rec.op === 'state' && Array.isArray(rec.ids)) {
        for (const id of rec.ids) {
          const item = this.byId.get(id)
          if (!item) continue
          item.state = rec.state === 'inflight' ? 'pending' : rec.state
          if (FINAL_STATES.has(rec.state)) item.deliveredAt = rec.at
          if (rec.via) item.via = rec.via
        }
      }
    }
    this.items.sort((a, b) => a.seq - b.seq)
  }

  insert(item: Omit<InboxItem, 'seq'>): InboxItem {
    const full: InboxItem = { ...item, seq: this.nextSeq++ }
    this.items.push(full)
    this.byId.set(full.envelope.id, full)
    this.append({ op: 'add', item: full })
    return full
  }

  writeState(items: readonly InboxItem[], state: ItemState, at: number, via?: string): void {
    if (items.length === 0) return
    for (const i of items) {
      i.state = state
      if (FINAL_STATES.has(state)) i.deliveredAt = at
      if (via) i.via = via
    }
    if (state === 'inflight') return
    const line: LogLine = { op: 'state', ids: items.map((i) => i.envelope.id), state, at }
    if (via) line.via = via
    this.append(line)
  }

  /** Forgets old final items and rewrites the file when the log grew much larger than its content. */
  prune(now: number, retainFinal: number, retainMs: number): void {
    const finals = this.items.filter((i) => FINAL_STATES.has(i.state))
    const drop = new Set<InboxItem>()
    for (const i of finals) if (now - (i.deliveredAt ?? i.receivedAt) > retainMs) drop.add(i)
    const keep = finals.filter((i) => !drop.has(i))
    for (let k = 0; k < keep.length - retainFinal; k++) {
      const i = keep[k]
      if (i) drop.add(i)
    }
    if (drop.size > 0) {
      this.items = this.items.filter((i) => !drop.has(i))
      for (const i of drop) this.byId.delete(i.envelope.id)
    }
    if (this.lines > 4 * (this.items.length + 50)) this.compact()
  }

  compact(): void {
    const body = this.items
      .map((i) =>
        JSON.stringify({ op: 'add', item: i.state === 'inflight' ? { ...i, state: 'pending' } : i }),
      )
      .join('\n')
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, body ? `${body}\n` : '', { mode: 0o600 })
    renameSync(tmp, this.file)
    this.lines = this.items.length
  }

  private append(line: LogLine): void {
    appendFileSync(this.file, `${JSON.stringify(line)}\n`, { mode: 0o600 })
    this.lines++
  }
}

function sanitizeItem(raw: unknown): InboxItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Partial<InboxItem>
  const env = EnvelopeSchema.safeParse(r.envelope)
  if (!env.success || typeof r.seq !== 'number' || typeof r.receivedAt !== 'number') return undefined
  const states: ItemState[] = ['pending', 'inflight', 'delivered', 'partial', 'consumed', 'dropped']
  if (!r.state || !states.includes(r.state)) return undefined
  const item: InboxItem = {
    seq: r.seq,
    envelope: env.data,
    ui: r.ui && typeof r.ui.fromLabel === 'string' ? r.ui : { fromLabel: '' },
    receivedAt: r.receivedAt,
    state: r.state,
    fromLabel: typeof r.fromLabel === 'string' ? r.fromLabel : '',
  }
  if (typeof r.deliveredAt === 'number') item.deliveredAt = r.deliveredAt
  if (typeof r.via === 'string') item.via = r.via
  if (r.dropReason) item.dropReason = r.dropReason
  if (typeof r.fromVendor === 'string') item.fromVendor = r.fromVendor
  if (typeof r.fromNote === 'string') item.fromNote = r.fromNote
  if (typeof r.question === 'string') item.question = r.question
  return item
}

/** Items taken by one delivery path, waiting for the hand-off result. */
export class Delivery {
  private settled = false

  constructor(
    private readonly store: InboxStore,
    readonly inbox: AgentInbox,
    readonly items: readonly { item: InboxItem; truncated: boolean }[],
    readonly via: string,
    private readonly notes: readonly DropNote[],
    /** States before the delivery began; a rollback restores them (re-reads of delivered items stay delivered). */
    readonly prior: ReadonlyMap<InboxItem, ItemState>,
  ) {}

  get ids(): string[] {
    return this.items.map((i) => i.item.envelope.id)
  }

  commit(): void {
    if (this.settled) return
    this.settled = true
    this.store.settle(this, true)
  }

  rollback(): void {
    if (this.settled) return
    this.settled = true
    this.store.settle(this, false)
  }

  get dropNotes(): readonly DropNote[] {
    return this.notes
  }
}

export class InboxStore {
  private readonly inboxes = new Map<string, AgentInbox>()
  /** Message id -> local agents whose copy is not final yet. */
  private readonly open = new Map<string, Set<string>>()
  private readonly drops = new Map<string, Map<string, DropNote>>()
  private readonly maxPending: number
  private readonly retainFinal: number
  private readonly retainMs: number

  constructor(private readonly opts: InboxStoreOptions) {
    this.maxPending = opts.maxPending ?? 200
    this.retainFinal = opts.retainFinal ?? 300
    this.retainMs = opts.retainMs ?? 7 * 24 * 60 * 60_000
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 })
  }

  /** Loads every inbox on disk so acks account for all local copies of a message. */
  loadAll(): void {
    let files: string[] = []
    try {
      files = readdirSync(this.opts.dir)
    } catch {
      return
    }
    for (const f of files) {
      const m = /^(a_[0-9a-z]{16})\.jsonl$/.exec(f)
      if (m?.[1] && ID_PATTERNS.agent.test(m[1])) this.get(m[1])
    }
  }

  get(agentId: string): AgentInbox {
    let inbox = this.inboxes.get(agentId)
    if (inbox) return inbox
    inbox = new AgentInbox(agentId, join(this.opts.dir, `${agentId}.jsonl`))
    inbox.load(this.opts.log)
    for (const i of inbox.all()) if (!FINAL_STATES.has(i.state)) this.markOpen(i.envelope.id, agentId)
    this.inboxes.set(agentId, inbox)
    return inbox
  }

  agentIds(): string[] {
    return [...this.inboxes.keys()]
  }

  /** True when any local inbox holds this message id. */
  seen(id: string): { final: boolean } | undefined {
    let found = false
    for (const inbox of this.inboxes.values()) {
      const item = inbox.get(id)
      if (!item) continue
      found = true
      if (!FINAL_STATES.has(item.state)) return { final: false }
    }
    return found ? { final: true } : undefined
  }

  /** Stores a new message for one local agent. Overflow drops the oldest pending item. */
  add(agentId: string, item: Omit<InboxItem, 'seq'>): InboxItem {
    const inbox = this.get(agentId)
    const now = this.opts.now()
    if (item.state === 'pending') {
      const pending = inbox.pending()
      if (pending.length >= this.maxPending) {
        const oldest = pending.slice(0, pending.length - this.maxPending + 1)
        for (const o of oldest) o.dropReason = 'overflow'
        this.noteDrop(agentId, oldest, 'overflow')
        this.finish(inbox, oldest, 'dropped', now)
      }
    }
    const stored = inbox.insert(item)
    if (FINAL_STATES.has(stored.state)) {
      if (stored.state === 'dropped' && stored.dropReason) this.noteDrop(agentId, [stored], stored.dropReason)
      this.settleOpen(stored.envelope.id, agentId)
    } else {
      this.markOpen(stored.envelope.id, agentId)
    }
    return stored
  }

  /**
   * Announces the local agents a message is about to be stored for. Until each copy is final the hub is
   * not acked, even when the first copy is final the moment it is stored.
   */
  expect(id: string, agentIds: readonly string[]): void {
    for (const agentId of agentIds) this.markOpen(id, agentId)
  }

  /** This agent's copy is final: ack once no other local copy is open. */
  private settleOpen(id: string, agentId: string): void {
    const set = this.open.get(id)
    set?.delete(agentId)
    if (set && set.size > 0) return
    this.open.delete(id)
    this.opts.onAck([id])
  }

  /** Marks items inflight for a delivery path. Callers then commit or roll back. */
  begin(agentId: string, items: readonly { item: InboxItem; truncated: boolean }[], via: string): Delivery {
    const inbox = this.get(agentId)
    const prior = new Map(items.map((i) => [i.item, i.item.state] as const))
    inbox.writeState(
      items.map((i) => i.item),
      'inflight',
      this.opts.now(),
    )
    const notes = [...(this.drops.get(agentId)?.values() ?? [])]
    this.drops.delete(agentId)
    return new Delivery(this, inbox, items, via, notes, prior)
  }

  /** Pending drop notes without taking them (for formatting before a delivery begins). */
  peekDropNotes(agentId: string): DropNote[] {
    return [...(this.drops.get(agentId)?.values() ?? [])]
  }

  settle(d: Delivery, ok: boolean): void {
    const now = this.opts.now()
    if (!ok) {
      // Memory only: the log still holds each item's earlier state.
      for (const { item } of d.items) item.state = d.prior.get(item) ?? 'pending'
      for (const note of d.dropNotes) this.mergeDrop(d.inbox.agentId, note)
      return
    }
    const full = d.items.filter((i) => !i.truncated).map((i) => i.item)
    const cut = d.items.filter((i) => i.truncated).map((i) => i.item)
    this.finish(d.inbox, full, 'delivered', now, d.via)
    this.finish(d.inbox, cut, 'partial', now, d.via)
  }

  /** Final transition outside a Delivery (inbox tool reads of partial items, ask answers, drops). */
  finish(inbox: AgentInbox, items: readonly InboxItem[], state: ItemState, now: number, via?: string): void {
    if (items.length === 0) return
    inbox.writeState(items, state, now, via)
    if (!FINAL_STATES.has(state)) return
    const ids: string[] = []
    for (const i of items) {
      const set = this.open.get(i.envelope.id)
      set?.delete(inbox.agentId)
      if (!set || set.size === 0) {
        this.open.delete(i.envelope.id)
        ids.push(i.envelope.id)
      }
    }
    if (ids.length > 0) this.opts.onAck(ids)
  }

  prune(): void {
    const now = this.opts.now()
    for (const inbox of this.inboxes.values()) inbox.prune(now, this.retainFinal, this.retainMs)
  }

  compactAll(): void {
    for (const inbox of this.inboxes.values()) {
      try {
        inbox.compact()
      } catch (e) {
        this.opts.log.warn('inbox compaction failed', {
          agentId: inbox.agentId,
          error: e instanceof Error ? e.message : String(e),
        })
      }
    }
  }

  private markOpen(id: string, agentId: string): void {
    let set = this.open.get(id)
    if (!set) {
      set = new Set()
      this.open.set(id, set)
    }
    set.add(agentId)
  }

  private noteDrop(
    agentId: string,
    items: readonly InboxItem[],
    reason: 'rate' | 'repeat' | 'overflow',
  ): void {
    for (const i of items) {
      this.mergeDrop(agentId, { label: i.fromLabel, rate: 0, repeat: 0, overflow: 0, [reason]: 1 })
    }
  }

  private mergeDrop(agentId: string, note: DropNote): void {
    let byLabel = this.drops.get(agentId)
    if (!byLabel) {
      byLabel = new Map()
      this.drops.set(agentId, byLabel)
    }
    const cur = byLabel.get(note.label) ?? { label: note.label, rate: 0, repeat: 0, overflow: 0 }
    cur.rate += note.rate
    cur.repeat += note.repeat
    cur.overflow += note.overflow
    byLabel.set(note.label, cur)
  }
}
