import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ROOT } from './helpers'

const WORKFLOWS = join(ROOT, '.github/workflows')
const read = (name: string) => readFileSync(join(WORKFLOWS, name), 'utf8')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('the workflows', () => {
  it('name every action by commit', () => {
    for (const file of readdirSync(WORKFLOWS)) {
      const uses = read(file).match(/uses: .*/g) ?? []
      expect(uses.length, file).toBeGreaterThan(0)
      for (const line of uses) expect(line, file).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
    }
  })
})

describe('publishing a release', () => {
  /** The script of the last step of release.yml. */
  function publishScript(): string {
    const [, script = ''] = read('release.yml').split(/name: Publish the release[\s\S]*?run: \|\n/)
    return script.replace(/^ {10}/gm, '')
  }

  /** Runs it with a stand-in `gh` that knows these releases, and returns what it asked `gh` to change. */
  function publish(tag: string, released: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'om-gh-'))
    dirs.push(dir)
    const log = join(dir, 'log')
    writeFileSync(log, '')
    writeFileSync(
      join(dir, 'gh'),
      `#!/bin/sh
case "$2" in
  view) case " ${released.join(' ')} " in *" $3 "*) exit 0 ;; *) exit 1 ;; esac ;;
  list) printf '%s\\n' ${released.join(' ')} ;;
  *) echo "$*" >> '${log}' ;;
esac
`,
    )
    chmodSync(join(dir, 'gh'), 0o755)
    // The way GitHub runs a step.
    const res = spawnSync('/bin/bash', ['-e', '-c', publishScript()], {
      env: { PATH: `${dir}:/usr/bin:/bin`, TAG: tag },
      encoding: 'utf8',
    })
    expect(res.status, res.stderr).toBe(0)
    return readFileSync(log, 'utf8').trim()
  }

  it('gives everybody the highest version, not the newest tag', () => {
    expect(publish('v0.2.0', [])).toMatch(/^release create v0\.2\.0 .* --latest$/)
    expect(publish('v0.10.0', ['v0.9.0', 'v0.2.0'])).toMatch(/ --latest$/)
    expect(publish('v0.1.5', ['v0.2.0', 'v0.1.4'])).toMatch(/ --latest=false$/)
    expect(publish('v0.3.0-beta.1', ['v0.2.0'])).toMatch(/ --prerelease$/)
  })

  it('never replaces a file that people have installed', () => {
    const calls = publish('v0.2.0', ['v0.2.0'])
    expect(calls).toMatch(/^release upload v0\.2\.0 officemates\.tgz officemates\.tgz\.sha256$/)
  })
})
