import { describe, expect, it } from 'vitest'
import { OPENAPI_NAME } from '../../src/demo/artifacts'
import { createRng } from '../../src/demo/rng'
import { SCENARIOS, scenarioOrder } from '../../src/demo/scenarios'
import { PHRASINGS, phrase, rotation, type Scenario, type ScenarioId } from '../../src/demo/stage'
import { LIMITS } from '../../src/shared/limits'
import { ArtifactNameSchema, MimeSchema } from '../../src/shared/protocol'
import { assertValidDiff, assertValidOpenApi, type Obj } from './checks'
import { RecordingStage } from './recording-stage'
import { readYaml } from './yaml-reader'

const WITH_APPROVAL: readonly ScenarioId[] = ['contract', 'ci', 'migration']

async function playOnce(scenario: Scenario, round: number, decision: 'allow' | 'deny', seed = 1) {
  const stage = new RecordingStage(createRng(seed))
  stage.decide = () => decision
  await scenario.run({ stage, rng: createRng(seed + round), round })
  return stage
}

/** Plays the endless story like the director does, on one stage, so direct-message rooms carry over. */
async function playStory(seed: number, runs: number): Promise<RecordingStage> {
  const rng = createRng(seed)
  const stage = new RecordingStage(rng.fork('world'))
  let flip = false
  stage.decide = () => {
    flip = !flip
    return flip ? 'allow' : 'deny'
  }
  const rounds = new Map<ScenarioId, number>(
    SCENARIOS.map((s) => [s.id, rng.int(0, s.variants * PHRASINGS - 1)]),
  )
  let n = 0
  for (const scenario of scenarioOrder(rng.fork('order'))) {
    if (n >= runs) break
    const round = rounds.get(scenario.id) ?? 0
    rounds.set(scenario.id, round + 1)
    await scenario.run({ stage, rng: rng.fork(`${scenario.id}:${n++}`), round })
  }
  return stage
}

describe('scenario rotation', () => {
  it('visits every variant and phrasing before repeating one', () => {
    const seen = new Set<string>()
    for (let r = 0; r < 3 * PHRASINGS; r++) {
      const { variant, cycle } = rotation(r, 3)
      seen.add(`${variant}/${phrase(['a', 'b', 'c'], cycle)}`)
    }
    expect(seen.size).toBe(3 * PHRASINGS)
    expect(rotation(7, 3)).toEqual({ variant: 1, cycle: 2 })
    expect(phrase(['a', 'b', 'c', 'd', 'e'], 7)).toBe('c')
  })

  it('opens with the API contract story and never plays one scenario twice in a row', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const order = scenarioOrder(createRng(seed))
      const ids: ScenarioId[] = []
      for (const s of order) {
        ids.push(s.id)
        if (ids.length === 200) break
      }
      expect(ids[0]).toBe('contract')
      for (let i = 1; i < ids.length; i++) expect(ids[i]).not.toBe(ids[i - 1])
      for (const s of SCENARIOS) expect(ids).toContain(s.id)
    }
  })
})

describe('scenario scripts', () => {
  it('never trip the loop brake, even after hours of looping', async () => {
    for (const seed of [1, 7, 42, 1234, 99_999]) {
      const stage = await playStory(seed, 150)
      expect(stage.loops, `seed ${seed}`).toEqual([])
      expect(stage.lowContent, `seed ${seed}`).toEqual([])
      expect(stage.meetings.length).toBe(150)
    }
  })

  for (const scenario of SCENARIOS) {
    it(`${scenario.id}: every variant has a DM exchange, a meeting with markers, an artifact and a summary`, async () => {
      for (let round = 0; round < scenario.variants * PHRASINGS; round++) {
        for (const decision of ['allow', 'deny'] as const) {
          const stage = await playOnce(scenario, round, decision)
          const where = `${scenario.id} round ${round} (${decision})`
          const dm = stage.messages.filter((m) => m.room.startsWith('dm:'))
          expect(
            dm.map((m) => m.type),
            where,
          ).toEqual(['ask', 'answer'])
          expect(stage.meetings, where).toHaveLength(1)
          const meeting = stage.meetings[0]
          const said = stage.messages.filter((m) => m.room === meeting?.room)
          expect(said.length, where).toBeGreaterThanOrEqual(5)
          expect(
            said.some((m) => m.text.includes('[DECISION]')),
            where,
          ).toBe(true)
          expect(
            said.some((m) => m.text.includes('[TODO]')),
            where,
          ).toBe(true)
          expect(new Set(said.map((m) => m.from)).size, where).toBeGreaterThanOrEqual(2)
          expect(stage.artifacts.length, where).toBeGreaterThanOrEqual(1)
          expect(
            said.some((m) => m.type === 'artifact'),
            where,
          ).toBe(true)
          expect(meeting?.summary?.length ?? 0, where).toBeGreaterThan(40)
          const approvals = WITH_APPROVAL.includes(scenario.id) ? 1 : 0
          expect(stage.approvals, where).toHaveLength(approvals)
          if (decision === 'deny' && approvals) {
            // The script reacts to the operator's refusal instead of carrying on as if it had passed.
            const after = stage.messages.slice(stage.approvals[0]?.at).filter((m) => m.room === meeting?.room)
            expect(
              after.some((m) => /operator/i.test(m.text)),
              where,
            ).toBe(true)
            expect(
              after.some((m) => m.text.startsWith('[RESULT]')),
              where,
            ).toBe(false)
            expect(meeting?.summary, where).toMatch(/operator/i)
          }
        }
      }
    })
  }

  it('stay within protocol limits', async () => {
    const stage = await playStory(31_337, 48)
    for (const m of stage.messages) {
      expect(m.text.length).toBeGreaterThan(0)
      expect(m.text.length).toBeLessThanOrEqual(LIMITS.TEXT_MAX)
    }
    for (const { plan, summary } of stage.meetings) {
      expect(plan.topic.length).toBeLessThanOrEqual(LIMITS.TOPIC_MAX)
      expect((plan.agenda ?? '').length).toBeLessThanOrEqual(LIMITS.AGENDA_MAX)
      expect((summary ?? '').length).toBeLessThanOrEqual(LIMITS.SUMMARY_MAX)
      expect(plan.invite).not.toContain(plan.host)
    }
    for (const a of stage.activities) {
      if (a.activity)
        expect(a.activity.label.length, a.activity.label).toBeLessThanOrEqual(LIMITS.ACTIVITY_LABEL_MAX)
      if (a.note) expect(a.note.length).toBeLessThanOrEqual(LIMITS.STATUS_NOTE_MAX)
    }
    for (const { draft } of stage.approvals) {
      expect(draft.tool.length).toBeLessThanOrEqual(100)
      expect(draft.summary.length, draft.summary).toBeLessThanOrEqual(200)
      expect(draft.detail.length).toBeLessThanOrEqual(4_000)
      expect(draft.reasons.length).toBeLessThanOrEqual(10)
      for (const r of draft.reasons) expect(r.length).toBeLessThanOrEqual(200)
      expect(draft.label.length, draft.label).toBeLessThanOrEqual(LIMITS.ACTIVITY_LABEL_MAX)
    }
    for (const a of stage.artifacts) {
      expect(ArtifactNameSchema.safeParse(a.name).success, a.name).toBe(true)
      expect(MimeSchema.safeParse(a.mime).success, a.mime).toBe(true)
      expect((a.note ?? '').length).toBeLessThanOrEqual(500)
      expect(Buffer.byteLength(a.content)).toBeLessThanOrEqual(LIMITS.ARTIFACT_MAX)
      expect(a.text).toContain('{v}')
    }
  })

  it('share real artifacts: valid OpenAPI that tracks its version, valid diffs, SQL and specs', async () => {
    const stage = await playStory(2_024, 40)
    const kinds = new Set(stage.artifacts.map((a) => a.mime))
    expect(kinds).toEqual(new Set(['application/yaml', 'text/x-diff', 'application/sql', 'text/markdown']))
    for (const a of stage.artifacts) {
      if (a.name === OPENAPI_NAME) {
        const doc = readYaml(a.content) as Obj
        assertValidOpenApi(doc)
        expect((doc.info as Obj).version).toBe(`1.${a.version + 3}.0`)
      } else if (a.mime === 'text/x-diff') {
        expect(assertValidDiff(a.content)).toBeGreaterThan(0)
      } else {
        expect(a.content.trim().length).toBeGreaterThan(100)
      }
    }
  })
})
