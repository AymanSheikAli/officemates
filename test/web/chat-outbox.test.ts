import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Draft, Outbox } from '../../web/src/chat/outbox'
import { type Outcome, REQUEST_TIMEOUT_MS, Requests } from '../../web/src/net/requests'

const draft: Draft = { view: { kind: 'team' }, recipients: ['a'], everyone: false, text: 'hello' }

describe('Outbox', () => {
  it('shows a message while it is on its way and lets go of it once the hub has it', async () => {
    let done: (o: Outcome) => void = () => {}
    const box = new Outbox(
      () =>
        new Promise((r) => {
          done = r
        }),
      () => 1,
    )
    const sent = box.send(draft)
    expect(box.get().items).toMatchObject([{ text: 'hello', state: 'sending' }])
    done({ ok: true, id: 'm' })
    await sent
    expect(box.get().items).toEqual([])
  })

  it('keeps the text and the reason when it fails, and can send it again', async () => {
    const results: Outcome[] = [{ ok: false, error: 'db is not in this office.' }, { ok: true }]
    const box = new Outbox(
      async () => results.shift() as Outcome,
      () => 1,
    )
    await box.send(draft)
    const [item] = box.get().items
    expect(item).toMatchObject({ state: 'failed', error: 'db is not in this office.', text: 'hello' })
    await box.retry(item?.id ?? '')
    expect(box.get().items).toEqual([])
  })

  it('drops one that arrived although the connection broke, and keeps one that did not', async () => {
    const box = new Outbox(
      async () => ({ ok: false, unknown: true, error: 'gone' }),
      () => 1,
    )
    await box.send(draft)
    await box.send({ ...draft, text: 'second' })
    box.reconcile((o) => o.text === 'hello')
    expect(box.get().items.map((o) => o.text)).toEqual(['second'])
  })
})

describe('Requests', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('matches a result to its request', async () => {
    const r = new Requests()
    const { reqId, outcome } = r.run(() => true)
    r.settle('other', { ok: false })
    r.settle(reqId, { ok: true, id: 'm_1' })
    expect(await outcome).toEqual({ ok: true, id: 'm_1' })
  })

  it('fails at once without a connection', async () => {
    const { outcome } = new Requests().run(() => false)
    expect(await outcome).toMatchObject({
      ok: false,
      error: 'There is no connection to the office right now.',
    })
  })

  it('says it does not know when the connection drops or nothing comes back', async () => {
    const r = new Requests()
    const dropped = r.run(() => true)
    r.abandon()
    expect(await dropped.outcome).toMatchObject({ ok: false, unknown: true })
    const silent = r.run(() => true)
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS)
    expect(await silent.outcome).toMatchObject({ ok: false, unknown: true })
  })
})
