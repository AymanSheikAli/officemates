import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { FakeDaemon, removeHome, tempHome, writeDummyConfig } from './fake-daemon'

// `officemates mcp` as Claude Code starts it: a child process that speaks MCP over stdio, here to a fake daemon.

export const ROOT = resolve(__dirname, '../..')
export const CLI = join(ROOT, 'src/cli/main.ts')
export const FIXTURE = join(ROOT, 'test/mcp/fixtures/fake-officemates.mjs')

/** The test runner itself may run inside an agent session; none of that may leak into the server. */
export function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(CLAUDE|OFFICEMATES_|AI_AGENT|CURSOR_)/.test(k) || k === 'CLAUDECODE') continue
    env[k] = v
  }
  return env
}

export interface Started {
  client: Client
  transport: StdioClientTransport
  stderr: () => string
}

export const open: Started[] = []
export const cleanups: Array<() => Promise<void> | void> = []

export async function startServer(
  home: string,
  env: Record<string, string> = {},
  clientInfo = { name: 'claude-code', version: '9.9.9' },
  modern = false,
): Promise<Started> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', CLI, 'mcp'],
    cwd: ROOT,
    stderr: 'pipe',
    env: {
      ...cleanEnv(),
      OFFICEMATES_HOME: home,
      OFFICEMATES_PROGRESS_MS: '150',
      // Never start a real daemon from these tests.
      OFFICEMATES_SELF: JSON.stringify([process.execPath, '-e', 'process.exit(1)']),
      ...env,
    },
  })
  let err = ''
  transport.stderr?.on('data', (c: Buffer) => {
    err += c.toString()
  })
  const client = new Client(clientInfo, modern ? { versionNegotiation: { mode: 'auto' } } : {})
  await client.connect(transport)
  const started = { client, transport, stderr: () => err }
  open.push(started)
  return started
}

export function text(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? []
  return content.map((c) => c.text ?? '').join('')
}

export async function stopServers(): Promise<void> {
  for (const s of open.splice(0)) await s.client.close().catch(() => {})
  for (const c of cleanups.splice(0).reverse()) await c()
}

export async function withDaemon(handlers: ConstructorParameters<typeof FakeDaemon>[1] = {}) {
  const home = tempHome()
  writeDummyConfig(home)
  const daemon = await new FakeDaemon(home, handlers).start()
  cleanups.push(() => removeHome(home))
  cleanups.push(() => daemon.stop())
  return { home, daemon }
}
