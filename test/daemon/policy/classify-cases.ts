import { expect, it } from 'vitest'
import { type Classification, type ClassifyContext, classify } from '../../../src/daemon/policy/classify'

// Shared by the classifier tests: one project, and tables of commands written one per line.

export const PROJ = '/Users/dev/proj'
/** What the project of these tests has installed: packages with their versions, and programs in node_modules/.bin. */
const NPM = new Map(
  `typescript=5.9.3 vitest=5.0.1 eslint=10.0.2 prettier=3.7.0 playwright=1.58.0 vite=8.0.3 tsx=4.21.0 prisma=7.1.0
  drizzle-kit=0.32.0 knex=3.2.0 sequelize-cli=6.7.0 migrate=2.2.0 some-tool=1.0.0 @scope/pkg=1.2.3`
    .split(/\s+/)
    .map((x) => x.split('=') as [string, string]),
)
const PYTHON = new Map([['ruff', '0.15.1']])
const PROGRAMS = new Set([...[...NPM.keys()].filter((name) => !/^typescript$|\//.test(name)), 'tsc'])
export const ctx: ClassifyContext = {
  cwd: PROJ,
  projectRoot: PROJ,
  home: '/Users/dev',
  installed: {
    version: (registry, name) => (registry === 'npm' ? NPM : PYTHON).get(name),
    program: (name) => PROGRAMS.has(name),
  },
}
export const bash = (command: string, c: ClassifyContext = ctx) =>
  classify({ toolName: 'Bash', input: { command } }, c)
export const tool = (toolName: string, input: Record<string, unknown> = {}, c: ClassifyContext = ctx) =>
  classify({ toolName, input }, c)

/** A conversation that already wrote these files (path in the project -> content when known). */
export const changed = (files: Record<string, string | null>): ClassifyContext => ({
  ...ctx,
  written: new Map(Object.entries(files).map(([p, c]) => [p.startsWith('/') ? p : `${PROJ}/${p}`, c])),
})

export function expectRisky(r: Classification, ...fragments: string[]): void {
  expect(r.risky, JSON.stringify(r)).toBe(true)
  for (const f of fragments) {
    expect(
      r.reasons.some((x) => x.includes(f)),
      `missing "${f}" in ${JSON.stringify(r.reasons)}`,
    ).toBe(true)
  }
}

export function expectQuiet(r: Classification): void {
  expect(r.reasons).toEqual([])
  expect(r.risky).toBe(false)
}

/**
 * The commands of a String.raw block, one per line. ⏎ stands for a line break inside a command, and \${ and
 * \` for the characters themselves.
 */
const commands = (block: string) =>
  block
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replaceAll('⏎', '\n')
        .replace(/\\(?=\$\{|`)/g, ''),
    )
    .filter(Boolean)

/** One test per command: it asks, and one of its reasons contains the text. */
export function asks(reason: string, block: string): void {
  for (const command of commands(block)) it(command, () => expectRisky(bash(command), reason))
}

/** The same in a conversation that wrote these files before. */
export function asksAfter(files: Record<string, string | null>, reason: string, block: string): void {
  for (const command of commands(block)) {
    it(`${command}, after writing ${Object.keys(files).join(', ')}`, () =>
      expectRisky(bash(command, changed(files)), reason))
  }
}

export function staysQuiet(block: string): void {
  for (const command of commands(block)) it(command, () => expectQuiet(bash(command)))
}

/** Quiet, category 'read' (so observe does not ask either) and nothing private enters the conversation. */
export function onlyReads(block: string): void {
  for (const command of commands(block)) {
    it(command, () => {
      const r = bash(command)
      expectQuiet(r)
      expect(r.category).toBe('read')
      expect(r.taint).toBeUndefined()
    })
  }
}
