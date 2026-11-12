import type { Rng } from '../rng'
import type { Scenario, ScenarioId } from '../stage'
import { ciScenario } from './ci'
import { componentScenario } from './component'
import { contractScenario } from './contract'
import { migrationScenario } from './migration'

export const SCENARIOS: readonly Scenario[] = [
  contractScenario,
  ciScenario,
  migrationScenario,
  componentScenario,
]

/**
 * Endless scenario order. The first is always the API contract story (it shows every feature: DM, meeting,
 * artifact, approval). After that, shuffled cycles that never play the same scenario twice in a row.
 */
export function* scenarioOrder(rng: Rng, scenarios: readonly Scenario[] = SCENARIOS): Generator<Scenario> {
  const first = scenarios.find((s) => s.id === 'contract') ?? scenarios[0]
  if (!first) return
  yield first
  let last: ScenarioId = first.id
  for (;;) {
    let cycle = rng.shuffle(scenarios)
    if (cycle.length > 1 && cycle[0]?.id === last) cycle = [...cycle.slice(1), cycle[0] as Scenario]
    for (const s of cycle) {
      yield s
      last = s.id
    }
  }
}
