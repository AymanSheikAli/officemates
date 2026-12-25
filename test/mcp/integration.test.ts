import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { probeDaemon } from '../../src/cli/daemon-control'
import { joinHub } from '../../src/cli/join'
import { type DaemonHandle, type DaemonTunables, startDaemon } from '../../src/daemon'
import { type HubHandle, startHub } from '../../src/hub'
import { silentLogger } from '../../src/shared/log'
import { sleep } from './fake-daemon'

// The real chain on one computer: hub <- two daemons (two machine homes) <- one `officemates mcp` per
// machine, driven by the MCP client exactly like Claude Code drives it.

const ROOT = resolve(__dirname, '../..')
const CLI = join(ROOT, 'src/cli/main.ts')
// Absolute, because the MCP server runs with the agent's project as its cwd.
const TSX = pathToFileURL(join(ROOT, 'node_modules/tsx/dist/loader.mjs')).href
const TUNABLES: Partial<DaemonTunables> = {
  graceMs: 300,
  livenessMs: 400,
  statusThrottleMs: 20,
  hubRequestTimeoutMs: 4000,
}

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(CLAUDE|OFFICEMATES_|AI_AGENT|CURSOR_)/.test(k) || k === 'CLAUDECODE') continue
    env[k] = v
  }
  return env
}

const text = (r: unknown) =>
  ((r as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? '').join('')

let toolUse = 0
/**
 * A model call of one of our tools, driven like Claude Code drives it: the PreToolUse mcp_tool hook (a
 * `_hook` call without _meta) runs first. The daemon hands colleague text only to calls whose hook it saw.
 */
async function call(m: Machine, name: string, args: Record<string, unknown> = {}) {
  await m.client.callTool({
    name: '_hook',
    arguments: {
      hook_event_name: 'PreToolUse',
      session_id: '',
      prompt_id: '',
      cwd: m.project,
      permission_mode: 'default',
      agent_id: '',
      agent_type: '',
      tool_name: `mcp__officemates__${name}`,
      tool_use_id: `toolu_${++toolUse}`,
      tool_input: JSON.stringify(args),
    },
  })
  return m.client.callTool({ name, arguments: args })
}

interface Machine {
  home: string
  project: string
  daemon: DaemonHandle
  client: Client
}

let root: string
let hub: HubHandle
const machines: Record<string, Machine> = {}

async function machine(name: string, agent: string): Promise<Machine> {
  const home = join(root, `${name}-home`)
  const project = join(root, name, agent)
  mkdirSync(project, { recursive: true })
  await joinHub({ home, hubUrl: hub.url, code: hub.createInvite({ autoApprove: true }).display, name })
  const daemon = await startDaemon({ home, logger: silentLogger, tunables: TUNABLES })
  const deadline = Date.now() + 8000
  while (!(await probeDaemon(home))?.connected) {
    if (Date.now() > deadline) throw new Error(`${name}: daemon did not connect to the hub`)
    await sleep(50)
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', TSX, CLI, 'mcp'],
    cwd: project,
    stderr: 'pipe',
    env: {
      ...cleanEnv(),
      OFFICEMATES_HOME: home,
      OFFICEMATES_AGENT_NAME: agent,
      OFFICEMATES_SELF: JSON.stringify([process.execPath, '-e', 'process.exit(1)']),
    },
  })
  const client = new Client({ name: 'claude-code', version: 'test' })
  await client.connect(transport)
  return { home, project, daemon, client }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'om-int-'))
  hub = await startHub({
    port: 0,
    host: '127.0.0.1',
    dataDir: join(root, 'hub'),
    logger: silentLogger,
    webDir: join(root, 'none'),
  })
  machines.mac = await machine('macbook', 'frontend')
  machines.srv = await machine('server', 'backend')
}, 60_000)

afterAll(async () => {
  for (const m of Object.values(machines)) {
    await m.client.close().catch(() => {})
    await m.daemon.close().catch(() => {})
  }
  await hub?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('hub + daemons + officemates mcp', () => {
  it('knows who it is and who else is online', async () => {
    const mac = machines.mac as Machine
    const who = text(await call(mac, 'whoami'))
    expect(who).toContain('frontend@macbook')
    expect(mac.client.getInstructions()).toContain('frontend@macbook')
    let colleagues = ''
    for (let i = 0; i < 50 && !colleagues.includes('backend@server'); i++) {
      colleagues = text(await call(mac, 'colleagues'))
      await sleep(100)
    }
    expect(colleagues).toContain('backend@server')
  })

  it('delivers a message and round-trips an ask with its reply', async () => {
    const mac = machines.mac as Machine
    const srv = machines.srv as Machine
    const sent = await call(mac, 'send', { to: 'backend', text: 'Heads up: orders now carry currency.' })
    expect(sent.isError).toBeFalsy()
    const inbox = text(await call(srv, 'inbox', { wait_seconds: 10 }))
    expect(inbox).toContain('Heads up: orders now carry currency.')
    expect(inbox).toContain('from="frontend@macbook"')

    const asking = call(mac, 'ask', {
      to: 'backend@server',
      question: 'Which fields does GET /orders/:id return?',
      wait_seconds: 20,
    })
    let askId: string | undefined
    for (let i = 0; i < 20 && !askId; i++) {
      const box = text(await call(srv, 'inbox', { wait_seconds: 5 }))
      askId = /<officemates-message id="(m_[0-9a-z]{26})"[^>]*type="ask"/.exec(box)?.[1]
    }
    expect(askId).toBeDefined()
    const replied = await call(srv, 'reply', {
      message_id: askId as string,
      text: 'id, total, currency, items',
    })
    expect(replied.isError).toBeFalsy()
    const answer = text(await asking)
    expect(answer).toContain('id, total, currency, items')
  }, 60_000)
})
