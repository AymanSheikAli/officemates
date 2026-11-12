import { describe, expect, it } from 'vitest'
import {
  currencyBackfill,
  doubleCouponDiff,
  dropColumnMigration,
  emptyStateSpec,
  hunk,
  ordersOpenApi,
  partialIndexMigration,
  priceTagSpec,
  sequenceMigration,
  statusBadgeSpec,
  timezoneDiff,
} from '../../src/demo/artifacts'
import type { ApiFeature } from '../../src/demo/world'
import { assertValidDiff, assertValidOpenApi, type Obj } from './checks'
import { readYaml } from './yaml-reader'

function subsets(features: readonly ApiFeature[]): ApiFeature[][] {
  const out: ApiFeature[][] = [[]]
  for (const f of features) {
    for (const existing of [...out]) out.push([...existing, f])
  }
  return out
}

describe('orders OpenAPI contract', () => {
  it('is valid YAML and valid OpenAPI 3.1 for every combination of agreed changes', () => {
    for (const set of subsets(['money', 'fulfillment', 'pagination'])) {
      const text = ordersOpenApi({ version: set.length + 1, features: new Set(set) })
      const doc = readYaml(text) as Obj
      assertValidOpenApi(doc)
      const schemas = (doc.components as Obj).schemas as Obj
      expect('Money' in schemas).toBe(set.includes('money'))
      expect('Fulfillment' in schemas).toBe(set.includes('fulfillment'))
      expect('OrderPage' in schemas).toBe(set.includes('pagination'))
    }
  })

  it('reflects the money decision: Money on totals, total_cents deprecated', () => {
    const doc = readYaml(ordersOpenApi({ version: 2, features: new Set(['money']) })) as Obj
    const order = ((doc.components as Obj).schemas as Obj).Order as Obj
    const props = order.properties as Obj
    expect(props.total).toEqual({ $ref: '#/components/schemas/Money' })
    expect((props.total_cents as Obj).deprecated).toBe(true)
    expect(order.required).toContain('total')
    expect(order.required).not.toContain('total_cents')
    expect((doc.info as Obj).version).toBe('1.5.0')
    const before = readYaml(ordersOpenApi({ version: 1, features: new Set() })) as Obj
    expect((((before.components as Obj).schemas as Obj).Order as Obj).required).toContain('total_cents')
  })
})

describe('diff artifacts', () => {
  it('computes hunk headers and keeps blank context lines', () => {
    expect(hunk(3, 3, 'fn()', '\n a\n\n-b\n+c\n+d\n')).toBe('@@ -3,3 +3,4 @@ fn()\n a\n \n-b\n+c\n+d')
    expect(() => hunk(1, 1, '', '\nnot a diff line\n')).toThrow()
  })

  it('produces well-formed unified diffs', () => {
    expect(assertValidDiff(doubleCouponDiff('3f9c2e1'))).toBe(2)
    expect(assertValidDiff(timezoneDiff('a1b2c3d'))).toBe(2)
  })
})

describe('sql and spec artifacts', () => {
  it('writes migrations with up and down steps', () => {
    for (const sql of [
      partialIndexMigration('0045_orders_open_created_idx'),
      sequenceMigration('0044_orders_number_seq', 100_600),
      dropColumnMigration('0046_drop_orders_total_cents'),
    ]) {
      expect(sql).toContain('-- +migrate Up')
      expect(sql).toContain('-- +migrate Down')
      expect(sql.trim().endsWith(';')).toBe(true)
    }
    expect(partialIndexMigration('x')).toContain('migrate:no-transaction')
    expect(currencyBackfill(5000)).toContain('LIMIT 5000')
  })

  it('writes component specs with a props block', () => {
    for (const md of [statusBadgeSpec('2.9'), emptyStateSpec(), priceTagSpec()]) {
      expect(md.startsWith('# ')).toBe(true)
      expect(md).toContain('## Props')
      expect(md.match(/```/g)?.length).toBe(2)
    }
    expect(statusBadgeSpec('2.9')).toContain('2.9:1')
  })
})
