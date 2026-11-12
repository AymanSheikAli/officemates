import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { InboxStore } from '../../src/daemon/inbox'
import type { InboxItem } from '../../src/daemon/types'
import { newMessageId } from '../../src/shared/ids'
import { silentLogger } from '../../src/shared/log'
import type { Envelope } from '../../src/shared/protocol'
import { tempDir } from './helpers'

const A = 'a_aaaaaaaaaaaaaaaa'
const B = 'a_bbbbbbbbbbbbbbbb'

function env(text = 'hi', id = newMessageId()): Envelope {
  return {
    v: 1,
    id,
    ts: Date.now(),
    from: { kind: 'agent', agentId: 'a_0123456789abcdef', deviceId: 'd_0123456789abcdef' },
    to: { kind: 'agent', agentId: A },
    type: 'chat',
    text,
    sig: 'a'.repeat(86),
  }
}

function base(e: Envelope): Omit<InboxItem, 'seq' | 'state'> {
  return {
    envelope: e,
    ui: { fromLabel: 'x@y' },
    receivedAt: Date.now(),
    fromLabel: 'x@y',
    fromVendor: 'claude-code',
  }
}

function store(dir = tempDir('omi-'), opts: { maxPending?: number } = {}) {
  const acks: string[][] = []
  const s = new InboxStore({ dir, log: silentLogger, now: Date.now, onAck: (ids) => acks.push(ids), ...opts })
  return { s, acks, dir }
}

const all = (i: InboxItem) => ({ item: i, truncated: false })

describe('inbox ledger', () => {
  it('delivers once: begin + commit makes items final and acks', () => {
    const { s, acks } = store()
    const e = env()
    const it1 = s.add(A, { ...base(e), state: 'pending' })
    expect(s.get(A).pending()).toHaveLength(1)
    const d = s.begin(A, [all(it1)], 'UserPromptSubmit')
    expect(it1.state).toBe('inflight')
    expect(s.get(A).pending()).toHaveLength(0)
    expect(acks).toHaveLength(0)
    d.commit()
    expect(it1.state).toBe('delivered')
    expect(it1.via).toBe('UserPromptSubmit')
    expect(acks).toEqual([[e.id]])
    d.commit()
    expect(acks).toHaveLength(1)
  })

  it('rolls back to pending when the hand-off failed', () => {
    const { s, acks } = store()
    const it1 = s.add(A, { ...base(env()), state: 'pending' })
    const d = s.begin(A, [all(it1)], 'listen')
    d.rollback()
    expect(it1.state).toBe('pending')
    expect(acks).toHaveLength(0)
    expect(s.get(A).pending()).toHaveLength(1)
  })

  it('a rolled-back re-read keeps already delivered items delivered', () => {
    const { s } = store()
    const it1 = s.add(A, { ...base(env()), state: 'pending' })
    s.begin(A, [all(it1)], 'inbox').commit()
    const d = s.begin(A, [all(it1)], 'inbox')
    d.rollback()
    expect(it1.state).toBe('delivered')
  })

  it('marks truncated items partial; the inbox tool still lists them as unread', () => {
    const { s, acks } = store()
    const it1 = s.add(A, { ...base(env('long')), state: 'pending' })
    s.begin(A, [{ item: it1, truncated: true }], 'Stop').commit()
    expect(it1.state).toBe('partial')
    expect(acks).toHaveLength(1)
    expect(s.get(A).pending()).toHaveLength(0)
    expect(
      s
        .get(A)
        .unread()
        .map((i) => i.envelope.id),
    ).toEqual([it1.envelope.id])
  })

  it('acks a message only when every local copy is final', () => {
    const { s, acks } = store()
    const e = env()
    const a = s.add(A, { ...base(e), state: 'pending' })
    const b = s.add(B, { ...base(e), state: 'pending' })
    s.begin(A, [all(a)], 'UserPromptSubmit').commit()
    expect(acks).toHaveLength(0)
    s.begin(B, [all(b)], 'PostToolBatch').commit()
    expect(acks).toEqual([[e.id]])
  })

  it('acks dropped and consumed items at once', () => {
    const { s, acks } = store()
    const e1 = env()
    const e2 = env()
    s.add(A, { ...base(e1), state: 'dropped', dropReason: 'repeat' })
    s.add(A, { ...base(e2), state: 'consumed', via: 'ask' })
    expect(acks).toEqual([[e1.id], [e2.id]])
    expect(s.peekDropNotes(A)).toEqual([{ label: 'x@y', rate: 0, repeat: 1, overflow: 0 }])
  })

  it('drop notes travel with a delivery and come back on rollback', () => {
    const { s } = store()
    s.add(A, { ...base(env()), state: 'dropped', dropReason: 'rate' })
    const it1 = s.add(A, { ...base(env()), state: 'pending' })
    const d = s.begin(A, [all(it1)], 'Stop')
    expect(d.dropNotes).toHaveLength(1)
    expect(s.peekDropNotes(A)).toHaveLength(0)
    d.rollback()
    expect(s.peekDropNotes(A)).toEqual([{ label: 'x@y', rate: 1, repeat: 0, overflow: 0 }])
  })

  it('drops the oldest pending item beyond the cap', () => {
    const { s, acks } = store(undefined, { maxPending: 3 })
    const items = [0, 1, 2, 3].map((n) => s.add(A, { ...base(env(`m${n}`)), state: 'pending' }))
    expect(items[0]?.state).toBe('dropped')
    expect(items[0]?.dropReason).toBe('overflow')
    expect(acks.flat()).toEqual([items[0]?.envelope.id])
    expect(
      s
        .get(A)
        .pending()
        .map((i) => i.envelope.text),
    ).toEqual(['m1', 'm2', 'm3'])
  })

  it('knows which ids it has seen and whether they are final', () => {
    const { s } = store()
    const e = env()
    expect(s.seen(e.id)).toBeUndefined()
    const it1 = s.add(A, { ...base(e), state: 'pending' })
    expect(s.seen(e.id)).toEqual({ final: false })
    s.begin(A, [all(it1)], 'inbox').commit()
    expect(s.seen(e.id)).toEqual({ final: true })
  })

  it('persists as JSONL and reloads; inflight becomes pending again', () => {
    const { s, dir } = store()
    const e1 = env('one')
    const e2 = env('two')
    const i1 = s.add(A, { ...base(e1), state: 'pending' })
    const i2 = s.add(A, { ...base(e2), state: 'pending' })
    s.begin(A, [all(i1)], 'UserPromptSubmit').commit()
    s.begin(A, [all(i2)], 'listen')
    const lines = readFileSync(join(dir, `${A}.jsonl`), 'utf8')
      .trim()
      .split('\n')
    expect(lines.length).toBe(3)
    const reloaded = new InboxStore({ dir, log: silentLogger, now: Date.now, onAck: () => {} })
    reloaded.loadAll()
    const box = reloaded.get(A)
    expect(box.get(e1.id)?.state).toBe('delivered')
    expect(box.get(e2.id)?.state).toBe('pending')
    expect(box.pending().map((i) => i.seq)).toEqual([2])
    const i3 = reloaded.add(A, { ...base(env('three')), state: 'pending' })
    expect(i3.seq).toBe(3)
  })

  it('reads after a cursor, skipping dropped and consumed items', () => {
    const { s } = store()
    const i1 = s.add(A, { ...base(env('1')), state: 'pending' })
    s.add(A, { ...base(env('2')), state: 'dropped', dropReason: 'repeat' })
    const i3 = s.add(A, { ...base(env('3')), state: 'pending' })
    s.begin(A, [all(i1)], 'inbox').commit()
    expect(
      s
        .get(A)
        .after(0)
        .map((i) => i.envelope.text),
    ).toEqual(['1', '3'])
    expect(
      s
        .get(A)
        .after(i1.seq)
        .map((i) => i.seq),
    ).toEqual([i3.seq])
  })

  it('prunes old final items and compacts the log', () => {
    let now = Date.now()
    const dir = tempDir('omi-')
    const s = new InboxStore({ dir, log: silentLogger, now: () => now, onAck: () => {}, retainMs: 1000 })
    for (let n = 0; n < 30; n++) {
      const it1 = s.add(A, { ...base(env(`m${n}`)), state: 'pending' })
      s.begin(A, [all(it1)], 'inbox').commit()
    }
    const keep = s.add(A, { ...base(env('fresh')), state: 'pending' })
    now += 5000
    s.prune()
    s.get(A).compact()
    expect(
      s
        .get(A)
        .all()
        .map((i) => i.envelope.id),
    ).toEqual([keep.envelope.id])
    const lines = readFileSync(join(dir, `${A}.jsonl`), 'utf8')
      .trim()
      .split('\n')
    expect(lines).toHaveLength(1)
  })

  it('ignores corrupt lines', () => {
    const { s, dir } = store()
    s.add(A, { ...base(env('ok')), state: 'pending' })
    const file = join(dir, `${A}.jsonl`)
    appendFileSync(file, '{not json\n{"op":"add","item":{"bogus":true}}\n')
    const r = new InboxStore({ dir, log: silentLogger, now: Date.now, onAck: () => {} })
    expect(r.get(A).pending()).toHaveLength(1)
  })
})
