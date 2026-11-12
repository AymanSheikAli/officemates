import { describe, expect, it } from 'vitest'
import { installPlan, loaderArgs, selfLaunch } from '../../src/cli/self'

describe('how generated configs start officemates', () => {
  it('points at the bundle and its hook client when one is given', () => {
    const plan = installPlan({
      OFFICEMATES_CLI_PATH: '/opt/om/dist/cli.mjs',
      OFFICEMATES_NODE: '/usr/bin/node',
    })
    expect(plan.bundled).toBe(true)
    expect(plan.mcp).toEqual({ command: '/usr/bin/node', args: ['/opt/om/dist/cli.mjs', 'mcp'] })
    expect(plan.hook('SessionStart')).toEqual({
      command: '/usr/bin/node',
      args: ['/opt/om/dist/hook.mjs', 'SessionStart'],
    })
    expect(plan.cli.args).toEqual(['/opt/om/dist/cli.mjs'])
  })

  it('honours an explicit self command (tests) and passes loaders on with absolute paths', () => {
    expect(selfLaunch({ OFFICEMATES_SELF: '["node","/x/fake.mjs"]' })).toEqual({
      command: 'node',
      args: ['/x/fake.mjs'],
    })
    expect(selfLaunch({ OFFICEMATES_SELF: 'not json' }).command).toBe(process.execPath)
    const args = loaderArgs(['--inspect-brk', '--import', 'tsx', '--require=./x.cjs', '--no-warnings'])
    expect(args[0]).toBe('--import')
    expect(args[1]).toMatch(/^file:\/\/.*node_modules\/tsx\//)
    expect(args[2]).toMatch(/^--require=\/.*\/x\.cjs$/)
    expect(args[3]).toBe('--no-warnings')
    expect(args).toHaveLength(4)
  })
})
