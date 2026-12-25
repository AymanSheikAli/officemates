import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOW_MEANING,
  describeAllow,
  describeLocalPolicy,
  looseningWarning,
  OFFICE_STRICTER,
  reachableOfficeNote,
} from '../../src/cli/local-policy'
import { pidAlive } from '../../src/cli/lock'
import {
  ALLOW_POLICIES,
  allowModeOf,
  DEFAULT_LOCAL_POLICY,
  loadMachineConfig,
  saveMachineConfig,
} from '../../src/shared/config'
import { writeDummyConfig } from '../mcp/fake-daemon'
import { cleanEnv, ROOT, runCli } from './helpers'

const FIXTURE = join(ROOT, 'test/mcp/fixtures/fake-officemates.mjs')
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

function joinedHome(): { home: string; config: string } {
  const home = mkdtempSync(join(tmpdir(), 'om-allow-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  writeDummyConfig(home)
  return { home, config: join(home, 'config.json') }
}

function setPolicy(path: string, policy: ReturnType<typeof loadMachineConfig>['policy']): void {
  saveMachineConfig(path, { ...loadMachineConfig(path), policy })
}

describe('officemates allow', () => {
  it('names the two combinations, and anything else custom with its values', () => {
    expect(allowModeOf(DEFAULT_LOCAL_POLICY)).toBe('read')
    expect(ALLOW_POLICIES.work).toEqual({
      maxLevel: 'collaborate',
      operatorTrust: 'user',
      remoteApprovals: 'on',
    })
    expect(allowModeOf({ ...ALLOW_POLICIES.work })).toBe('work')
    const custom = { ...ALLOW_POLICIES.work, maxLevel: 'trusted' as const }
    expect(allowModeOf(custom)).toBe('custom')
    expect(describeAllow(custom)).toBe(
      'custom: policy.maxLevel trusted, policy.operatorTrust user, policy.remoteApprovals on',
    )
  })

  it('shows and sets the mode in config.json', async () => {
    const { home, config } = joinedHome()
    const env = cleanEnv({ OFFICEMATES_HOME: home })
    const before = await runCli(['allow'], { env })
    expect(before.stdout).toMatch(/^read: /)
    expect(before.stdout).toContain('officemates allow work')

    const work = await runCli(['allow', 'work'], { env })
    expect(work.code, work.stderr).toBe(0)
    expect(work.stdout).toMatch(/What anyone signed in to .* writes counts as typed by you\./)
    expect(loadMachineConfig(config).policy).toEqual(ALLOW_POLICIES.work)

    expect((await runCli(['allow', 'read'], { env })).code).toBe(0)
    expect(loadMachineConfig(config).policy).toEqual(ALLOW_POLICIES.read)

    const wrong = await runCli(['allow', 'everything'], { env })
    expect(wrong.code).toBe(2)
    expect(loadMachineConfig(config).policy).toEqual(ALLOW_POLICIES.read)
  })

  it('asks for a join first', async () => {
    const home = mkdtempSync(join(tmpdir(), 'om-allow-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const res = await runCli(['allow', 'work'], { env: cleanEnv({ OFFICEMATES_HOME: home }) })
    expect(res.code).toBe(1)
    expect(res.stderr).toContain('officemates up')
  })

  it('takes effect at once: a running daemon starts again with the new setting', async () => {
    const { home } = joinedHome()
    const log = join(home, 'fake.log')
    const env = cleanEnv({
      OFFICEMATES_HOME: home,
      OFFICEMATES_SELF: JSON.stringify([process.execPath, FIXTURE]),
      FAKE_OM_LOG: log,
    })
    const daemons = () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { pid: number })
    cleanups.push(() => {
      for (const d of daemons()) if (pidAlive(d.pid)) process.kill(d.pid)
    })
    await runCli(['daemon', 'start'], { env })
    const res = await runCli(['allow', 'work'], { env })
    expect(res.code, res.stderr).toBe(0)
    expect(daemons().map((d) => pidAlive(d.pid))).toEqual([false, true])
    await runCli(['config', 'set', 'policy.remoteApprovals', 'off'], { env })
    expect(daemons().map((d) => pidAlive(d.pid))).toEqual([false, false, true])
  })
})

describe('the words for the settings of a computer', () => {
  it('say "you" to the person who reads them', () => {
    const meanings = [
      ...Object.values(ALLOW_POLICIES),
      { ...ALLOW_POLICIES.work, maxLevel: 'trusted' as const },
    ]
      .flatMap(describeLocalPolicy)
      .map((l) => l.meaning)
    const texts = [
      ...Object.values(ALLOW_MEANING),
      ...meanings,
      OFFICE_STRICTER,
      looseningWarning('policy.operatorTrust', 'user') ?? '',
    ]
    expect(texts.filter((t) => t === '' || /operator|\bthey\b/i.test(t))).toEqual([])
    expect(ALLOW_MEANING.read).toContain('every command that does more than read')
    expect(ALLOW_MEANING.work).toBe(
      'What you write in the office counts as typed by you on this computer, and you can answer permission questions there. Risky steps that other agents ask for need an OK.',
    )
  })
})

describe('an office that others can reach', () => {
  it('is worth a line on a computer that obeys its operator, and only there', () => {
    const { home, config } = joinedHome()
    const { hubId } = loadMachineConfig(config)
    expect(reachableOfficeNote(home, hubId)).toBeUndefined()
    setPolicy(config, ALLOW_POLICIES.work)
    expect(reachableOfficeNote(home, hubId)).toContain('officemates allow read')
    expect(reachableOfficeNote(home, 'h_0000000000000000')).toBeUndefined()
    expect(reachableOfficeNote(join(home, 'nowhere'), hubId)).toBeUndefined()
  })
})
