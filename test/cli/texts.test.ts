import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { INSTALL_COMMAND } from '../../src/shared/install'
import { ROOT } from './helpers'

/** Every text file below the folder, without the built plugin bundle. */
function filesIn(folder: string): string[] {
  return readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && /\.(ts|md|json|yml)$/.test(f.name))
    .map((f) => join(f.parentPath, f.name))
}

describe('what the CLI and the plugin tell people', () => {
  const files = ['src/cli', 'plugin', '.github'].flatMap(filesIn)

  it('never sends them to the npm registry, where the package is not', () => {
    const wrong = /npx (-y )?officemates|npm (install|i) (-g )?officemates\b/
    expect(files.filter((f) => wrong.test(readFileSync(f, 'utf8')))).toEqual([])
    expect(INSTALL_COMMAND).toMatch(
      /^npm install -g --allow-remote=all https:\/\/github\.com\/.+\/officemates\.tgz$/,
    )
  })

  it('is the command in the guides', () => {
    for (const guide of ['README.md', 'docs/self-hosting.md']) {
      const text = readFileSync(join(ROOT, guide), 'utf8').replace(/ \\\n +/g, ' ')
      expect(text, guide).toContain(INSTALL_COMMAND)
    }
  })

  it('uses plain punctuation', () => {
    expect(files.filter((f) => readFileSync(f, 'utf8').includes('\u2014'))).toEqual([])
  })
})
