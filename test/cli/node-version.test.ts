import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NODE_WANTED, oldNode } from '../../src/cli/node-version'

describe('the version of Node.js', () => {
  it('names one that is too old, and what to install', () => {
    for (const old of ['18.20.6', '20.19.0', '22.12.0'])
      expect(oldNode(old)).toEqual({
        message: `Node.js ${old} is too old for Officemates`,
        hint: expect.stringContaining('22.13 or newer'),
      })
    for (const fine of ['22.13.0', '22.14.0', '24.1.0']) expect(oldNode(fine)).toBeUndefined()
    expect(oldNode()).toBeUndefined()
  })

  it('is the one package.json asks for', () => {
    const { engines } = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'))
    expect(engines.node).toBe(`>=${NODE_WANTED.replace(/\.0$/, '')}`)
  })
})
