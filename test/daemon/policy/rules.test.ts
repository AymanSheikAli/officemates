import { expect, it } from 'vitest'
import { RULE_TABLES } from '../../../src/daemon/policy/rules/index'

// The tables are merged into one map, where a second rule for a program would silently replace the first.
it('gives every program one rule', () => {
  const programs = RULE_TABLES.flat().flatMap(([names]) =>
    typeof names === 'string' ? names.trim().split(/\s+/) : [...names],
  )
  expect(programs.filter((name, i) => programs.indexOf(name) !== i)).toEqual([])
  expect(programs).not.toContain('')
})
