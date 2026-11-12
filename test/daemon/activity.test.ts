import { describe, expect, it } from 'vitest'
import { activityFor, officematesToolName, shareableActivity } from '../../src/daemon/activity'

const cwd = '/w/repo'
const noScrub = (s: string) => s

describe('activity mapping', () => {
  it('maps the built-in tools', () => {
    expect(activityFor('Bash', { command: 'npm test -- --watch=false' }, cwd)).toEqual({
      kind: 'bash',
      label: 'npm test -- --watch=false',
    })
    expect(activityFor('Edit', { file_path: '/w/repo/src/app.ts' }, cwd)).toEqual({
      kind: 'edit',
      label: 'src/app.ts',
    })
    expect(activityFor('Write', { file_path: '/etc/hosts' }, cwd)).toEqual({
      kind: 'edit',
      label: '/etc/hosts',
    })
    expect(activityFor('NotebookEdit', { notebook_path: '/w/repo/a.ipynb' }, cwd).label).toBe('a.ipynb')
    expect(activityFor('Read', { file_path: '/w/repo/README.md' }, cwd)).toEqual({
      kind: 'read',
      label: 'README.md',
    })
    expect(activityFor('Grep', { pattern: 'TODO' }, cwd)).toEqual({ kind: 'search', label: 'TODO' })
    expect(activityFor('Glob', { pattern: '**/*.ts' }, cwd)).toEqual({ kind: 'search', label: '**/*.ts' })
    expect(activityFor('WebFetch', { url: 'https://docs.example.com/a?b=c' }, cwd)).toEqual({
      kind: 'web',
      label: 'docs.example.com',
    })
    expect(activityFor('WebSearch', { query: 'zod v4 discriminated union' }, cwd).kind).toBe('web')
    expect(activityFor('Task', { description: 'Explore the API' }, cwd)).toEqual({
      kind: 'think',
      label: 'subagent: Explore the API',
    })
  })

  it('maps our own tools in both install forms, and other MCP tools', () => {
    expect(officematesToolName('mcp__officemates__ask')).toBe('ask')
    expect(officematesToolName('mcp__plugin_officemates_officemates__send')).toBe('send')
    expect(officematesToolName('mcp__github__get_issue')).toBeUndefined()
    expect(activityFor('mcp__officemates__ask', { to: 'frontend' }, cwd)).toEqual({
      kind: 'message',
      label: 'asking frontend',
    })
    expect(activityFor('mcp__plugin_officemates_officemates__send', { to: 'Orders API' }, cwd).label).toBe(
      'messaging Orders API',
    )
    expect(activityFor('mcp__github__get_issue', {}, cwd)).toEqual({
      kind: 'tool',
      label: 'github.get_issue',
    })
    expect(activityFor('mcp__plugin_foo_bar__baz', {}, cwd).label).toBe('foo_bar.baz')
    expect(activityFor('SomethingNew', {}, cwd)).toEqual({ kind: 'tool', label: 'SomethingNew' })
  })
})

describe('shareActivity', () => {
  const act = { kind: 'bash' as const, label: 'deploy --token abc' }
  it('full keeps scrubbed labels, kind-only drops them, off sends nothing', () => {
    expect(shareableActivity(act, 'full', (s) => s.replace('abc', '[REDACTED:token]'))).toEqual({
      kind: 'bash',
      label: 'deploy --token [REDACTED:token]',
    })
    expect(shareableActivity(act, 'kind-only', noScrub)).toEqual({ kind: 'bash', label: '' })
    expect(shareableActivity(act, 'off', noScrub)).toBeUndefined()
  })

  it('scrubs before it cuts, so a cut never leaves half a secret', () => {
    const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    const command = `${'x'.repeat(45)} ${secret}`
    const scrub = (s: string) => s.replace(/sk-ant-[A-Za-z0-9_-]{20,}/g, '[REDACTED:anthropic]')
    const raw = activityFor('Bash', { command }, cwd)
    const shared = shareableActivity(raw, 'full', scrub)
    expect(shared?.label).not.toContain('sk-ant')
    expect(shared?.label.length).toBeLessThanOrEqual(60)
  })

  it('caps labels at 80 characters', () => {
    const long = { kind: 'read' as const, label: 'a/'.repeat(100) }
    expect(shareableActivity(long, 'full', noScrub)?.label.length).toBeLessThanOrEqual(80)
  })
})
