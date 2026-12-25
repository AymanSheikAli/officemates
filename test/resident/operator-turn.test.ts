import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installPlan } from '../../src/cli/self'
import { ResidentRunner } from '../../src/resident/runner'
import { silentLogger } from '../../src/shared/log'
import {
  FakeMcp,
  joinHome,
  projectDir,
  startTestDaemon,
  startTestHub,
  tempDir,
  waitConnected,
  waitFor,
} from '../daemon/helpers'
import { TeamChat } from '../daemon/team-chat'

// A resident whose claude dies while it works for the operator: hub, daemon and runner are the real ones. claude
// is a script that speaks its stream; the test runs the hooks for it.

const FAKE_CLAUDE = resolve(__dirname, 'fixtures/fake-claude.mjs')

interface Start {
  pid: number
  sessionId: string
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function resident() {
  const hub = await startTestHub()
  cleanups.push(() => hub.stop())
  const office = new TeamChat(hub.handle)
  const home = await joinHome(hub.handle, 'mac')
  const daemon = await startTestDaemon(home)
  cleanups.push(() => daemon.stop())
  await waitConnected(daemon)
  const cwd = projectDir(tempDir('omw-'), 'webapp')
  const log = join(home, 'fake-claude.log')
  const runner = new ResidentRunner({
    home,
    name: 'backend',
    cwd,
    claudeBin: FAKE_CLAUDE,
    log: silentLogger,
    plan: installPlan({ OFFICEMATES_NODE: '/n', OFFICEMATES_CLI_PATH: '/c', OFFICEMATES_HOOK_PATH: '/h' }),
    env: { ...process.env, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_STATE: join(home, 'fake-state') },
    passEnv: ['FAKE_CLAUDE_LOG', 'FAKE_CLAUDE_STATE'],
    waitChunkMs: 300,
    backoff: { initialMs: 50, maxMs: 200 },
  })
  const running = runner.run()
  cleanups.push(async () => {
    await runner.stop('test cleanup')
    await running
  })

  const records = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : []
  /** The prompt a claude process got that is not `old`, and its hooks. */
  async function atWork(old?: Start) {
    const line = await waitFor(
      () => records().find((r) => r.pid !== old?.pid && r.kind === 'line' && r.msg.type === 'user'),
      10_000,
      'claude to get the message',
    )
    const args: string[] = records().find((r) => r.kind === 'start' && r.pid === line.pid).args
    const flag = args.includes('--resume') ? '--resume' : '--session-id'
    const start: Start = { pid: line.pid, sessionId: args[args.indexOf(flag) + 1] ?? '' }
    const agent = daemon.core.registry.live()[0]
    const mcp = await FakeMcp.connect(daemon, {
      cwd,
      sessionId: start.sessionId,
      agentId: agent?.agentId ?? '',
    })
    cleanups.push(() => mcp.close())
    return { start, flag, prompt: line.msg.message.content as string, mcp }
  }
  const agent = await waitFor(() => daemon.core.registry.live()[0], 10_000, 'the resident')
  await waitFor(() => agent.upserted, 10_000, 'the resident at the hub')
  return { office, agent, atWork }
}

describe('a resident whose claude is killed in the middle of an operator turn', () => {
  it('does the work again, and its answer reaches the operator', async () => {
    const { office, agent, atWork } = await resident()
    const id = office.say([agent], 'SLOW: is the release out?')
    const first = await atWork()
    await first.mcp.hook('SessionStart', { source: 'startup' })
    await first.mcp.hook('UserPromptSubmit', { prompt_id: 'p1', prompt: first.prompt })
    first.mcp.close()
    process.kill(first.start.pid, 'SIGKILL')

    const second = await atWork(first.start)
    expect(second.start.sessionId).toBe(first.start.sessionId)
    await second.mcp.hook('SessionStart', { source: second.flag === '--resume' ? 'resume' : 'startup' })
    await second.mcp.hook('UserPromptSubmit', { prompt_id: 'p2', prompt: second.prompt })
    await second.mcp.hook('Stop', { prompt_id: 'p2', last_assistant_message: 'It is out.' })
    const answer = await waitFor(() => office.answersTo(id)[0], 10_000, 'the answer')
    expect(answer.text).toBe('It is out.')
    expect(office.written).toHaveLength(1)
  }, 40_000)
})
