import { describe, expect, it } from 'vitest'
import {
  detectLoop,
  isPleasantry,
  isShortPleasantry,
  jaccard,
  LOOP,
  type LoopMessage,
  lowContentFlags,
  nameTokens,
  normalizeForBrakes,
  timeBrake,
  turnBrake,
  warnAtTurn,
} from '../../src/hub/brakes'

const msgs = (...pairs: [string, string][]): LoopMessage[] =>
  pairs.map(([senderId, text]) => ({ senderId, text }))

describe('normalizeForBrakes', () => {
  it('lowercases, folds apostrophes and strips punctuation', () => {
    expect(normalizeForBrakes("You're   WELCOME!!")).toBe('youre welcome')
    expect(normalizeForBrakes('You’re welcome.')).toBe('youre welcome')
  })
  it('turns emoji into a marker token', () => {
    expect(normalizeForBrakes('👍')).toBe('xemojix')
    expect(normalizeForBrakes('great 🎉🎉')).toBe('great xemojix xemojix')
  })
})

describe('pleasantry detection', () => {
  const positives = [
    'Thanks!',
    'thank you so much 🙏',
    'Sounds good, will do 👍',
    'Great, thanks for the update!',
    "You're welcome!",
    'No problem.',
    'ok',
    'Okay.',
    'Cheers',
    'Awesome!!',
    '👍',
    'Perfect, got it.',
    'Thanks a lot, really appreciate it',
    'Great work everyone',
    '',
    '...',
  ]
  for (const text of positives) {
    it(`flags ${JSON.stringify(text)}`, () => {
      expect(isShortPleasantry(text)).toBe(true)
    })
  }

  const negatives = [
    'Thanks, merged the PR.',
    'OK, I changed currency to ISO 4217.',
    'Sounds good. Next: add items[] to GET /orders/:id',
    'Yes',
    'Agreed',
    'Done: the migration ran on staging',
    'Great job on the migration, but the index on orders.created_at is missing',
    'Can you confirm the shape?',
  ]
  for (const text of negatives) {
    it(`does not flag ${JSON.stringify(text)}`, () => {
      expect(isShortPleasantry(text)).toBe(false)
    })
  }

  it('ignores colleague names when the names are known', () => {
    expect(isPleasantry('Thanks, frontend!')).toBe(false)
    expect(isPleasantry('Thanks, frontend!', nameTokens(['frontend@macbook-pro']))).toBe(true)
    expect(isPleasantry('Thanks db-migrator', nameTokens(['db-migrator@frankfurt-api']))).toBe(true)
  })

  it('only counts short texts as low content', () => {
    const long = `Thanks ${'so much '.repeat(10)}`.trim()
    expect(long.length).toBeGreaterThan(LOOP.LOW_CONTENT_MAX_CHARS)
    expect(isPleasantry(long)).toBe(true)
    expect(isShortPleasantry(long)).toBe(false)
  })
})

describe('jaccard', () => {
  it('measures token overlap', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['a', 'b']))).toBe(1)
    expect(jaccard(new Set(['a']), new Set(['b']))).toBe(0)
    expect(jaccard(new Set(['a', 'b', 'c']), new Set(['a', 'b', 'd']))).toBeCloseTo(0.5)
    expect(jaccard(new Set(), new Set())).toBe(1)
  })
})

describe('lowContentFlags', () => {
  const report =
    'The orders endpoint returns total currency and items for every order in the response body as agreed'
  it('flags near-duplicates of the same sender only', () => {
    const flags = lowContentFlags(
      msgs(['a', report], ['b', report], ['a', `${report} again`], ['c', 'unrelated note about deploys']),
    )
    expect(flags).toEqual([false, false, true, false])
  })
  it('compares against at most the last four messages of that sender', () => {
    const history = msgs(
      ['a', report],
      ['a', 'one totally different status line about tests'],
      ['a', 'two another different line about the schema change'],
      ['a', 'three yet another line about the deploy window'],
      ['a', 'four and one more about the review comments'],
      ['a', report],
    )
    expect(lowContentFlags(history).at(-1)).toBe(false)
  })
})

describe('detectLoop', () => {
  it('fires on three consecutive pleasantries', () => {
    expect(detectLoop(msgs(['a', 'Thanks!'], ['b', "You're welcome!"], ['a', 'Cheers 👍']))).toBe(true)
  })
  it('needs three in a row', () => {
    expect(detectLoop(msgs(['a', 'Thanks!'], ['b', "You're welcome!"]))).toBe(false)
    expect(
      detectLoop(msgs(['a', 'Thanks!'], ['b', 'Shipping v2 of the schema now'], ['a', 'ok'], ['b', 'Great'])),
    ).toBe(false)
  })
  it('only fires when the newest message extends the run', () => {
    const history = msgs(
      ['a', 'Thanks!'],
      ['b', 'Welcome!'],
      ['a', 'ok'],
      ['b', 'Deploying the fix to staging now'],
    )
    expect(detectLoop(history)).toBe(false)
  })
  it('catches agents repeating themselves in long messages', () => {
    const a = 'I will update the OpenAPI file with the total and currency fields and push it shortly'
    const b = 'Great, once you push the OpenAPI file I will regenerate the client and run the tests'
    const history = msgs(['a', a], ['b', b], ['a', `${a}.`], ['b', `${b}!`], ['a', a])
    expect(detectLoop(history)).toBe(true)
  })
  it('looks at the last window only', () => {
    const content = msgs(
      ['a', 'Shipping the schema'],
      ['b', 'Reviewing it now'],
      ['a', 'Pushed v2'],
      ['b', 'Left two comments on the PR'],
    )
    expect(detectLoop([...msgs(['a', 'thanks'], ['b', 'thanks'], ['a', 'thanks']), ...content])).toBe(false)
  })
})

describe('turn and time brakes', () => {
  it('warns at 80 % of the turn limit and ends at the limit', () => {
    expect(warnAtTurn(40)).toBe(32)
    expect(warnAtTurn(5)).toBe(4)
    expect(warnAtTurn(2)).toBe(1)
    expect(turnBrake(31, 40, false)).toBeNull()
    expect(turnBrake(32, 40, false)).toBe('warn')
    expect(turnBrake(33, 40, true)).toBeNull()
    expect(turnBrake(40, 40, true)).toBe('end')
    expect(turnBrake(41, 40, false)).toBe('end')
  })
  it('ends on deadline first, then idleness', () => {
    const m = { deadline: 10_000, lastMessageAt: 1_000 }
    expect(timeBrake(m, 5_000, 60_000)).toBeNull()
    expect(timeBrake(m, 10_000, 60_000)).toBe('max-duration')
    expect(timeBrake(m, 9_000, 8_000)).toBe('idle')
    expect(timeBrake({ deadline: 5_000, lastMessageAt: 0 }, 6_000, 1_000)).toBe('max-duration')
  })
})
