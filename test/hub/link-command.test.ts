import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { run } from '../../src/cli/commands/link'
import { startTestHub, type TestHub } from './helpers'
import { App } from './link-helpers'

// `officemates link` on the data directory of a running hub.

let hub: TestHub

beforeEach(async () => {
  hub = await startTestHub()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await hub.stop()
})

/** Runs the command and returns what it printed. */
async function link(...args: string[]): Promise<string> {
  let printed = ''
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed += String(chunk)
    return true
  })
  try {
    expect(await run([...args, '--data-dir', hub.dataDir])).toBe(0)
  } finally {
    write.mockRestore()
  }
  return printed
}

describe('officemates link', () => {
  it('prints a token that works, with the setup for common apps', async () => {
    const text = await link('Cursor', '--url', `${hub.url}/`)
    expect(text).toContain(`Address  ${hub.url}/mcp`)
    const token = /Token\s+(omk_\S{43})/.exec(text)?.[1] ?? ''
    expect(text).toContain(`"Authorization": "Bearer ${token}"`)
    expect(text).toContain(`http_headers = { Authorization = "Bearer ${token}" }`)
    expect(text).toContain(
      `gemini mcp add --scope user --transport http --header "Authorization: Bearer ${token}"`,
    )
    for (const app of [
      'Grok Build (Cursor)',
      'GitHub Copilot',
      'Codex',
      'Gemini CLI',
      'OpenCode',
      'Another app',
    ])
      expect(text).toContain(app)
    expect(text).toContain('It only talks with you.')
    const app = await App.connect(hub, token)
    expect(await app.call('whoami')).toContain('You are cursor@mcp')
    await app.close()
    expect(await link('--list')).toMatch(/cursor\s+cursor 1\.9\s+you\s+\d+s ago/)
  })

  it('lets the app talk with other agents only when asked to', async () => {
    expect(await link('codex', '--allow-agents')).toContain(
      'Nothing checks what it does with their messages.',
    )
    expect(hub.core.links.list()).toMatchObject([{ name: 'codex', peerTalk: true }])
  })

  it('removes a connection by its name', async () => {
    await link('My App')
    expect(await link('--revoke', 'My App')).toContain('Its token no longer works.')
    expect(await link('--list')).toContain('No connections.')
    await expect(run(['--revoke', 'nobody', '--data-dir', hub.dataDir])).rejects.toThrow("called 'nobody'")
  })

  it('says what is wrong with the arguments', async () => {
    await expect(run(['--data-dir', hub.dataDir])).rejects.toThrow('give one of')
    await expect(run(['a', '--list', '--data-dir', hub.dataDir])).rejects.toThrow('give one of')
    await expect(run(['a', '--data-dir', `${hub.dataDir}/none`])).rejects.toThrow('there is no office in')
    await link('a')
    await expect(link('a')).rejects.toMatchObject({
      message: "There is already a connection called 'a'.",
      hint: expect.stringContaining('officemates link --revoke <name>'),
    })
  })
})
