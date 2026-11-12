import { describe, expect, it } from 'vitest'
import { toYaml, type YamlValue, yamlString } from '../../src/demo/yaml'
import { readYaml } from './yaml-reader'

const roundTrip = (v: YamlValue) => expect(readYaml(toYaml(v))).toEqual(v)

describe('yaml writer', () => {
  it('quotes everything a YAML 1.1 parser would turn into something else', () => {
    const tricky = [
      'yes',
      'No',
      'ON',
      'off',
      'y',
      'n',
      'true',
      'null',
      '~',
      '200',
      '1.4.0',
      '0x1F',
      '0o17',
      '.inf',
      '1e3',
      '2026-11-12',
      '-5',
      '- item',
      'a: b',
      'a #b',
      '#comment',
      "it's",
      '"quoted"',
      '[x]',
      '{x}',
      '*alias',
      '&anchor',
      '!tag',
      '|',
      '>',
      '%x',
      '@x',
      '`x`',
      'trailing ',
      ' leading',
      '',
    ]
    for (const s of tricky) roundTrip({ value: s, list: [s] })
  })

  it('escapes control characters and line separators in double quotes', () => {
    const lineSep = String.fromCharCode(0x2028)
    const nel = String.fromCharCode(0x85)
    for (const s of ['two\nlines', 'tab\there', `ls${lineSep}x`, `nel${nel}x`, 'bell\u0007']) {
      const out = yamlString(s)
      expect(out.startsWith('"')).toBe(true)
      expect(out).not.toContain(lineSep)
      expect(out).not.toContain('\n')
      roundTrip({ s })
    }
  })

  it('leaves ordinary words, paths and media types unquoted', () => {
    expect(yamlString('Orders')).toBe('Orders')
    expect(yamlString('application/json')).toBe('application/json')
    expect(yamlString('Amount in minor units, cents (EUR).')).toBe('Amount in minor units, cents (EUR).')
    expect(toYaml({ $ref: '#/components/schemas/Money' })).toBe("$ref: '#/components/schemas/Money'\n")
    expect(toYaml({ '200': { description: 'ok' } })).toBe("'200':\n  description: ok\n")
  })

  it('round-trips nested documents with compact sequences, empty collections and numbers', () => {
    roundTrip({
      openapi: '3.1.0',
      security: [{ bearerAuth: [] }],
      tags: ['orders', 'admin'],
      matrix: [
        [1, 2],
        [3, 4],
      ],
      empty: {},
      none: null,
      flags: [true, false],
      numbers: { int: 42, neg: -7, float: 1.5, zero: 0 },
      paths: {
        '/orders/{id}': {
          get: {
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'The order' } },
          },
        },
      },
    })
  })

  it('refuses non-finite numbers', () => {
    expect(() => toYaml({ x: Number.NaN })).toThrow()
    expect(() => toYaml({ x: Number.POSITIVE_INFINITY })).toThrow()
  })
})
