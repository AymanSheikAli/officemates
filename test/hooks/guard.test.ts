import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GUARD_SCRIPT, GUARD_TAG, gateDir, gateFilePath } from '../../src/hooks/gate-file'
import { forgetGate, guardAnswer } from '../../src/hooks/guard'

const CLAUDE = 4242
let home: string

function gate(over: Record<string, unknown> = {}, pid = CLAUDE): void {
  const now = Date.now()
  mkdirSync(gateDir(home), { recursive: true })
  const file = {
    v: 1,
    claudePid: pid,
    mcpPid: process.pid,
    sessionId: 's1',
    since: now,
    beat: now,
    daemonAt: now,
  }
  writeFileSync(gateFilePath(home, pid), JSON.stringify({ ...file, ...over }))
}

const call = (over: Record<string, unknown> = {}) => ({ session_id: 's1', tool_name: 'Bash', ...over })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'om-guard-'))
  vi.stubEnv('OFFICEMATES_HOME', home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe('the guard', () => {
  it('has nothing to say without a file, and while the gate runs', async () => {
    expect(await guardAnswer(call(), CLAUDE)).toBeUndefined()
    gate()
    expect(await guardAnswer(call(), CLAUDE)).toBeUndefined()
  })

  it('refuses when the gate stopped, except pure reads and another conversation', async () => {
    gate({ beat: 0 })
    expect(await guardAnswer(call(), CLAUDE, 0)).toContain('"deny"')
    expect(await guardAnswer(call({ tool_name: 'mcp__officemates__send' }), CLAUDE, 0)).toContain('"deny"')
    expect(await guardAnswer(call({ tool_name: 'Read' }), CLAUDE, 0)).toBeUndefined()
    expect(await guardAnswer(call({ session_id: 's2' }), CLAUDE, 0)).toBeUndefined()
  })

  it('refuses what it cannot read: the file or the hook payload', async () => {
    mkdirSync(gateDir(home), { recursive: true })
    writeFileSync(gateFilePath(home, CLAUDE), '{')
    expect(await guardAnswer(call(), CLAUDE, 0)).toContain('its state file cannot be read')
    gate({ daemonAt: 0 })
    expect(await guardAnswer(undefined, CLAUDE, 0)).toContain('"deny"')
  })

  it('waits for a gate that only fell behind, for example after the computer slept', async () => {
    gate({ beat: 0 })
    setTimeout(() => gate(), 100)
    expect(await guardAnswer(call(), CLAUDE)).toBeUndefined()
  })

  it('is forgotten when its conversation ends, not when another one does', () => {
    gate()
    forgetGate('s2', CLAUDE)
    expect(existsSync(gateFilePath(home, CLAUDE))).toBe(true)
    forgetGate('s1', CLAUDE)
    expect(existsSync(gateFilePath(home, CLAUDE))).toBe(false)
  })
})

describe('its shell script', () => {
  const run = (...command: string[]) =>
    spawnSync('/bin/sh', ['-c', GUARD_SCRIPT, GUARD_TAG, ...command], { encoding: 'utf8' })

  it('starts nothing without a file', () => {
    expect(run('/no/such/command')).toMatchObject({ status: 0, stdout: '', stderr: '' })
  })

  it('hands over the process of Claude Code', () => {
    gate({}, process.pid)
    expect(run('/bin/echo', 'guard')).toMatchObject({ status: 0, stdout: `guard ${process.pid}\n` })
  })

  it('blocks when the guard itself cannot run', () => {
    gate({}, process.pid)
    const r = run('/no/such/command')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('its safety check could not run')
  })
})
