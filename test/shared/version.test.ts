import { expect, it } from 'vitest'
import { isAtLeast, olderOf } from '../../src/shared/version'

it('compares the numbers of versions, not their text', () => {
  expect(isAtLeast('0.10.0', '0.2.0')).toBe(true)
  expect(isAtLeast('0.2.0', '0.2.0')).toBe(true)
  expect(isAtLeast('0.1.9', '0.2.0')).toBe(false)
  expect(isAtLeast('1.0.0-beta.1', '0.2.0')).toBe(true)
  expect(isAtLeast('something', '0.2.0')).toBe(false)
})

it('says whether the page or the office is behind, and lets what runs from source go with any', () => {
  expect(olderOf('0.2.0', '0.2.0')).toBeNull()
  expect(olderOf('0.2.0', '0.2.1')).toBe('page')
  expect(olderOf('0.3.0', '0.2.1')).toBe('office')
  expect(olderOf('0.2.0', '0.0.0-dev')).toBeNull()
  expect(olderOf('0.0.0-dev', '0.2.0')).toBeNull()
})
