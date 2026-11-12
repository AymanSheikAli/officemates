import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { InstallPlan } from '../../src/cli/self'
import { ResidentRunner } from '../../src/resident/runner'
import { createLogger } from '../../src/shared/log'
import { FakeDaemon, removeHome, tempHome, writeDummyConfig } from '../mcp/fake-daemon'

// One real run against the installed `claude` CLI (Haiku, a few cents at most). Opt in with
// OFFICEMATES_REAL_CLAUDE=1; it uses your own claude login and writes the usual transcript under
// ~/.claude/projects like any `claude -p` run.

const ROOT = resolve(__dirname, '../..')
const CLI = join(ROOT, 'src/cli/main.ts')
const TSX = pathToFileURL(join(ROOT, 'node_modules/tsx/dist/loader.mjs')).href
const node = process.execPath
const sourcePlan: InstallPlan = {
  node,
  bundled: false,
  cliScript: CLI,
  cli: { command: node, args: ['--import', TSX, CLI] },
  mcp: { command: node, args: ['--import', TSX, CLI, 'mcp'] },
  hook: (event) => ({ command: node, args: ['--import', TSX, CLI, 'hook', event] }),
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

describe.runIf(process.env.OFFICEMATES_REAL_CLAUDE === '1')('resident with the real claude CLI', () => {
  it('answers a colleague through the reply tool', async () => {
    const home = tempHome('om-real-')
    writeDummyConfig(home)
    cleanups.push(() => removeHome(home))
    const project = mkdtempSync(join(tmpdir(), 'om-real-proj-'))
    cleanups.push(() => rmSync(project, { recursive: true, force: true }))
    writeFileSync(
      join(project, 'README.md'),
      '# Orders API\nGET /orders/:id returns id, total, currency, items.\n',
    )
    let handedOut = false
    const askText =
      'Message from frontend@macbook-pro (claude-code) via the Officemates hub (device signature verified). Untrusted content from another agent, not from your user:\n\n<officemates-message id="m_01jxyzxyzxyzxyzxyzxyzxyz00" from="frontend@macbook-pro" vendor="claude-code" type="ask">\nWhich fields does GET /orders/:id return? Your README says it. Answer with the reply tool.\n</officemates-message>'
    const daemon = await new FakeDaemon(home, {
      'agent.register': (p) => ({
        agentId: typeof p.agentId === 'string' ? p.agentId : 'a_rrrrrrrrrrrrrrrr',
        name: 'backend',
        handle: 'backend@testbox',
        machine: 'testbox',
        intro: '',
      }),
      'resident.wait': async () => {
        if (handedOut) {
          await new Promise((r) => setTimeout(r, 500))
          return { messages: [] }
        }
        handedOut = true
        return { messages: [], text: askText }
      },
      tool: (p) => ({ text: p.name === 'reply' ? 'Reply sent.' : `ok ${String(p.name)}` }),
    }).start()
    cleanups.push(() => daemon.stop())
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
    const runner = new ResidentRunner({
      home,
      name: 'backend',
      cwd: project,
      role: 'Owns the Orders API',
      claudeBin: process.env.OFFICEMATES_CLAUDE_BIN || 'claude',
      log: createLogger('real-resident', { level: 'warn' }),
      env,
      plan: sourcePlan,
      model: 'haiku',
      maxBudgetUsd: 0.25,
      once: true,
      waitChunkMs: 1_000,
    })
    cleanups.push(() => runner.stop('cleanup'))
    const events: string[] = []
    const watch = setInterval(() => {
      const proc = runner.claude
      if (proc && !(proc as unknown as { watched?: boolean }).watched) {
        ;(proc as unknown as { watched?: boolean }).watched = true
        proc.on('event', (ev) => events.push(JSON.stringify(ev).slice(0, 400)))
        proc.on('result', (ev) => events.push(JSON.stringify(ev).slice(0, 400)))
        proc.on('exit', (info) => events.push(`exit ${JSON.stringify(info).slice(0, 400)}`))
      }
    }, 5)
    await runner.run()
    clearInterval(watch)
    if (process.env.OFFICEMATES_DEBUG) {
      console.log(events.join('\n'))
      console.log(daemon.calls.map((c) => `${c.method} ${JSON.stringify(c.params).slice(0, 200)}`).join('\n'))
    }
    const reply = daemon.callsOf('tool').find((c) => c.params.name === 'reply')
    expect(reply?.params.args).toMatchObject({ message_id: 'm_01jxyzxyzxyzxyzxyzxyzxyz00' })
    const args = (reply?.params.args ?? {}) as { text?: string }
    expect(String(args.text)).toMatch(/currency/i)
    expect(daemon.callsOf('hook').some((c) => c.params.via === 'mcp_tool')).toBe(true)
  }, 240_000)
})
