import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type AgentReport, cannotBeWoken } from '../../src/cli/daemon-status'
import { versionOf } from '../../src/cli/detect'
import type { Check } from '../../src/cli/doctor/check'
import { loadMachineConfig, saveMachineConfig } from '../../src/shared/config'
import { homePaths } from '../../src/shared/paths'
import { FakeDaemon, type FakeHandler, removeHome, tempHome, writeDummyConfig } from '../mcp/fake-daemon'
import { cleanEnv, runCli } from './helpers'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const idle: AgentReport = {
  name: 'api',
  handle: 'api@testbox',
  vendor: 'claude-code',
  mode: 'interactive',
  online: true,
  state: 'idle',
  listening: true,
}

/** A joined computer whose daemon reports `status`. */
async function computer(status: Record<string, unknown>, hello?: FakeHandler) {
  const home = tempHome('om-doc-')
  cleanups.push(() => removeHome(home))
  writeDummyConfig(home)
  const daemon = await new FakeDaemon(home, { status: () => status, ...(hello ? { hello } : {}) }).start()
  cleanups.push(() => daemon.stop())
  const env = cleanEnv({
    HOME: home,
    OFFICEMATES_HOME: home,
    OFFICEMATES_CLAUDE_BIN: '/nonexistent',
    OFFICEMATES_CODEX_BIN: '/nonexistent',
  })
  const doctor = async () => {
    const res = await runCli(['doctor', '--json'], { env })
    const { checks } = JSON.parse(res.stdout) as { checks: Check[] }
    return Object.fromEntries(checks.map((c) => [c.id, c]))
  }
  return { home, env, doctor }
}

describe('idle sessions that no message can wake', () => {
  it('are Claude Code sessions without a listener; residents and Codex work another way', () => {
    expect(cannotBeWoken({ ...idle, listening: false })).toBe(true)
    expect(cannotBeWoken(idle)).toBe(false)
    for (const other of [
      { state: 'working' },
      { online: false },
      { mode: 'resident' },
      { vendor: 'codex' },
      { listening: undefined },
    ]) {
      expect(cannotBeWoken({ ...idle, listening: false, ...other }), JSON.stringify(other)).toBe(false)
    }
  })

  it('are named by doctor and marked in status', async () => {
    const deaf = { ...idle, name: 'web', handle: 'web@testbox', listening: false }
    const since = Date.now() - 5 * 60_000
    const { env, doctor } = await computer({ agents: [{ ...idle, listeningSince: since }, deaf] })
    const { listeners } = await doctor()
    expect(listeners).toMatchObject({ status: 'warn', message: 'messages cannot wake: web@testbox' })
    const { stdout } = await runCli(['status'], { env })
    expect(stdout).toMatch(/api@testbox .* yes, since 5m ago/)
    expect(stdout).toMatch(/web@testbox .* no\n/)
  })

  it('are not a warning when every one listens', async () => {
    const { doctor } = await computer({ agents: [idle] })
    expect((await doctor()).listeners?.status).toBe('ok')
  })
})

describe('the version of an agent', () => {
  it('comes without the name that Claude Code prints behind it', async () => {
    const dir = tempHome('om-ver-')
    cleanups.push(() => removeHome(dir))
    const bin = join(dir, 'claude')
    writeFileSync(bin, '#!/bin/sh\necho "2.1.400 (Claude Code)"\n', { mode: 0o755 })
    expect(await versionOf(bin)).toBe('2.1.400')
  })
})

describe('the way to the office', () => {
  const unconnected: FakeHandler = () => ({
    daemonVersion: 'test',
    deviceId: 'd_0123456789abcdef',
    machine: 'testbox',
    hubUrl: 'http://hub.test',
    connected: false,
  })

  it('says when the approval is missing, and when the office refused this computer', async () => {
    const waiting = await computer({ awaitingApproval: true }, unconnected)
    const checks = await waiting.doctor()
    expect(checks.approved).toMatchObject({
      status: 'fail',
      hint: 'In the office, open Settings, then Computers, and let it in.',
    })
    expect(checks.daemon?.status).toBe('ok')
    const away = await computer({}, unconnected)
    expect((await away.doctor()).daemon?.hint).toMatch(/daemon\.log$/)
    const refused = await computer({ fatal: 'this machine was revoked' }, unconnected)
    expect((await refused.doctor()).approved?.message).toContain('this machine was revoked')
  })

  it('warns about a hub that cannot pass answers to the operator', async () => {
    const old = await computer({ hub: { version: '0.1.0' } })
    expect((await old.doctor())['hub-version']).toMatchObject({ status: 'warn' })
    const unknown = await computer({})
    expect((await unknown.doctor())['hub-version']).toBeUndefined()
  })

  it('says what allow is set to, and when the daemon still enforces something else', async () => {
    const localPolicy = { maxLevel: 'collaborate', operatorTrust: 'user', remoteApprovals: 'on' } as const
    const c = await computer({ localPolicy, policy: { hubOperatorTrust: 'peer' } })
    const checks = await c.doctor()
    expect(checks.allow?.message).toMatch(/^allow is set to work: /)
    expect(checks.allow?.hint).toContain('officemates allow read')
    expect(checks['policy-applied']?.status).toBe('warn')
    expect(checks['office-trust']?.status).toBe('info')
    const path = homePaths(c.home).config
    saveMachineConfig(path, { ...loadMachineConfig(path), policy: localPolicy })
    expect((await c.doctor())['policy-applied']).toBeUndefined()
  })
})
