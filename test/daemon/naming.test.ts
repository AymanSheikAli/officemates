import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tableProcessSource } from '../../src/daemon/ancestry'
import {
  type FsProbe,
  findGitRoot,
  findProjectConfig,
  resolveAgentName,
  uniqueAgentName,
} from '../../src/daemon/naming'
import { tempDir } from './helpers'
import { unitCore } from './unit-core'

function fakeFs(files: Record<string, string>, dirs: string[] = []): FsProbe {
  const all = new Set([...Object.keys(files), ...dirs])
  return {
    exists: (p) => all.has(p),
    readFile: (p) => files[p],
    realpath: (p) => p,
  }
}

describe('naming', () => {
  it('finds the git root', () => {
    const fs = fakeFs({}, ['/w/repo/.git'])
    expect(findGitRoot('/w/repo/src/deep', fs)).toBe('/w/repo')
    expect(findGitRoot('/elsewhere', fs)).toBeUndefined()
  })

  it('uses .officemates.json between cwd and the git root', () => {
    const fs = fakeFs(
      {
        '/w/repo/.officemates.json': JSON.stringify({
          name: 'Backend API',
          role: 'Owns the Orders API',
          level: 'observe',
        }),
      },
      ['/w/repo/.git'],
    )
    const r = resolveAgentName({ cwd: '/w/repo/src', home: '/home/u' }, fs)
    expect(r.name).toBe('backend-api')
    expect(r.role).toBe('Owns the Orders API')
    expect(r.level).toBe('observe')
    expect(r.projectRoot).toBe('/w/repo')
    expect(r.project).toBe('repo')
    expect(r.marked).toBe(true)
  })

  it('does not look above the git root', () => {
    const fs = fakeFs({ '/w/.officemates.json': JSON.stringify({ name: 'outer' }) }, ['/w/repo/.git'])
    expect(findProjectConfig('/w/repo/src', { gitRoot: '/w/repo', home: '/home/u' }, fs)).toBeUndefined()
    expect(resolveAgentName({ cwd: '/w/repo/src', home: '/home/u' }, fs).name).toBe('repo')
  })

  it('outside a repository it stops at home', () => {
    const fs = fakeFs({ '/home/u/.officemates.json': JSON.stringify({ name: 'home-level' }) })
    expect(resolveAgentName({ cwd: '/home/u/scratch', home: '/home/u' }, fs).name).toBe('scratch')
  })

  it('reports and ignores an invalid project file', () => {
    const fs = fakeFs({ '/w/repo/.officemates.json': '{"name": 5}' }, ['/w/repo/.git'])
    const bad: string[] = []
    const r = resolveAgentName({ cwd: '/w/repo', home: '/h' }, fs, (p) => bad.push(p))
    expect(r.name).toBe('repo')
    expect(bad).toEqual(['/w/repo/.officemates.json'])
  })

  it('the name given for one session beats the project file, and so does a resident --role', () => {
    const fs = fakeFs(
      { '/w/repo/.officemates.json': JSON.stringify({ name: 'from-file', role: 'file role' }) },
      ['/w/repo/.git'],
    )
    expect(resolveAgentName({ cwd: '/w/repo', home: '/h' }, fs).name).toBe('from-file')
    const session = resolveAgentName({ cwd: '/w/repo', home: '/h', nameHint: 'reviewer' }, fs)
    expect(session).toMatchObject({ name: 'reviewer', role: 'file role' })
    const resident = resolveAgentName(
      { cwd: '/w/repo', home: '/h', nameHint: 'Night Shift', roleHint: 'runs CI', hintWins: true },
      fs,
    )
    expect(resident.name).toBe('night-shift')
    expect(resident.role).toBe('runs CI')
  })

  it('falls back to the cwd basename and sanitizes it', () => {
    const fs = fakeFs({})
    expect(resolveAgentName({ cwd: '/tmp/My Café Project!', home: '/h' }, fs).name).toBe('my-cafe-project')
    expect(resolveAgentName({ cwd: '/', home: '/h' }, fs).name).toBe('agent')
  })

  it('makes names unique with -2, -3', () => {
    const taken = new Set(['web', 'web-2'])
    expect(uniqueAgentName('web', (n) => taken.has(n))).toBe('web-3')
    expect(uniqueAgentName('api', (n) => taken.has(n))).toBe('api')
    const long = 'x'.repeat(48)
    const u = uniqueAgentName(long, (n) => n === long)
    expect(u.length).toBeLessThanOrEqual(48)
    expect(u.endsWith('-2')).toBe(true)
  })

  it('works on the real filesystem', () => {
    const root = tempDir('omn-')
    const repo = join(root, 'shop')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(repo, 'web', 'src'), { recursive: true })
    writeFileSync(join(repo, 'web', '.officemates.json'), JSON.stringify({ name: 'frontend' }))
    expect(resolveAgentName({ cwd: join(repo, 'web', 'src'), home: root }).name).toBe('frontend')
    expect(resolveAgentName({ cwd: repo, home: root }).name).toBe('shop')
  })
})

describe('a name given for one session with OFFICEMATES_AGENT_NAME', () => {
  // Claude Code starts the hook and the MCP server of a session side by side.
  for (const first of ['hook', 'MCP server']) {
    it(`counts when the ${first} of the session comes first`, async () => {
      const source = tableProcessSource([
        { pid: 4242, ppid: 1, args: 'claude', start: 'Mon Nov 10 10:00:00 2026' },
      ])
      const { core, hooks, conn, home } = unitCore({ deps: { processSource: source } })
      const cwd = join(home, 'orders')
      mkdirSync(cwd)
      writeFileSync(join(cwd, '.officemates.json'), JSON.stringify({ name: 'backend', role: 'Owns orders' }))
      const hook = () =>
        hooks.hook(
          {
            vendor: 'claude-code',
            event: 'SessionStart',
            payload: { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup', cwd },
            via: 'command',
            pid: 5000,
            ppid: 4242,
            env: { CLAUDE_PID: '4242', OFFICEMATES_AGENT_NAME: 'reviewer' },
          },
          conn,
        )
      const register = () =>
        core.register(
          { vendor: 'claude-code', cwd, pid: 5001, ppid: 4242, runtimePid: 4242, nameHint: 'reviewer' },
          conn,
        )
      for (const step of first === 'hook' ? [hook, register] : [register, hook]) await step()
      const agents = core.registry.all()
      expect(agents.map((a) => [a.name, a.role])).toEqual([['reviewer', 'Owns orders']])
    })
  }
})
