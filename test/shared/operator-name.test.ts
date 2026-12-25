import { expect, it } from 'vitest'
import { isOperatorName, noticeForPeople } from '../../src/shared/operator-name'

it('puts the notices of a meeting for the person who reads them', () => {
  const read = (notice: string) => noticeForPeople(notice, 'you')
  expect(read('The operator resumed this meeting.')).toBe('You resumed this meeting.')
  expect(read("Meeting 'Orders API' was ended by the operator.")).toBe(
    "Meeting 'Orders API' was ended by you.",
  )
  expect(read("Meeting 'Who is the operator.' ended: the turn limit (40) was reached.")).toBe(
    "Meeting 'Who is the operator.' ended: the turn limit (40) was reached.",
  )
})

it('leaves the summary to the place where people read it', () => {
  const ended = "Meeting 'Orders API' was ended by api@server."
  const summary = '\nSummary (written by api@server): [DECISION] Use cents\n[TODO] web: show them'
  expect(noticeForPeople(ended + summary, 'you')).toBe(ended)
})

it('knows the person by the names a model may use', () => {
  for (const name of ['operator', '@Operator', 'human', 'operator (hub)', 'team'])
    expect(isOperatorName(name), name).toBe(true)
  expect(isOperatorName('operations')).toBe(false)
})
