import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { childEnv, waitFor } from '../e2e-local/helpers'

// The real `claude` binary, started the way the VS Code extension starts it: one long-lived process that
// takes prompts and answers permission questions as JSON lines.

/** The installed binary, or undefined: the suites skip themselves then. */
export function findClaude(): string | undefined {
  const candidates = [process.env.OFFICEMATES_TEST_CLAUDE, join(homedir(), '.local/bin/claude')]
  return candidates.find((p): p is string => !!p && existsSync(p))
}

export type StreamEvent = Record<string, unknown> & { type?: string; subtype?: string }

export interface ClaudeOptions {
  claude: string
  /** A scratch HOME; the config folder lives inside it. */
  home: string
  cwd: string
  apiUrl: string
  /** Everything that is not the fake API goes to this proxy, which refuses and records it. */
  proxyUrl: string
  settings: unknown
  mcpConfig: unknown
  env?: Record<string, string>
  /** Runs this prompt and exits (`claude -p`) instead of a session with a window. */
  print?: string
}

const isQuestion = (e: StreamEvent): boolean =>
  e.type === 'control_request' && (e.request as { subtype?: string } | undefined)?.subtype === 'can_use_tool'

export class ClaudeSession {
  readonly events: StreamEvent[] = []
  /** Somebody sits at the window and says yes to every permission question. */
  attended = true
  stderr = ''
  readonly exited: Promise<number | null>
  private readonly answered = new Set<StreamEvent>()
  private buffer = ''
  private requests = 0
  private constructor(readonly child: ChildProcess) {
    child.stdout?.on('data', (chunk: Buffer) => this.read(chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString()
    })
    this.exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
  }

  static start(o: ClaudeOptions): ClaudeSession {
    const window = ['--input-format=stream-json', '--permission-prompt-tool=stdio']
    const args = [
      ...(o.print ? ['--print', o.print] : window),
      '--output-format=stream-json',
      '--verbose',
      '--permission-mode=default',
      '--setting-sources=user,project,local',
      `--settings=${JSON.stringify(o.settings)}`,
      `--mcp-config=${JSON.stringify(o.mcpConfig)}`,
    ]
    const env = childEnv(o.home, {
      CLAUDE_CONFIG_DIR: join(o.home, '.claude'),
      ...(o.print ? {} : { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }),
      ANTHROPIC_BASE_URL: o.apiUrl,
      ANTHROPIC_AUTH_TOKEN: 'fake',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1',
      HTTP_PROXY: o.proxyUrl,
      HTTPS_PROXY: o.proxyUrl,
      http_proxy: o.proxyUrl,
      https_proxy: o.proxyUrl,
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
      ...o.env,
    })
    const session = new ClaudeSession(spawn(o.claude, args, { cwd: o.cwd, env, stdio: 'pipe' }))
    if (o.print) session.child.stdin?.end()
    return session
  }

  /** A prompt the user typed. */
  prompt(text: string): void {
    this.write({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
    })
  }

  /** What Esc does in VS Code. */
  interrupt(): void {
    this.write({
      type: 'control_request',
      request_id: `r${++this.requests}`,
      request: { subtype: 'interrupt' },
    })
  }

  /** `result` events: one per finished turn. */
  results(): StreamEvent[] {
    return this.events.filter((e) => e.type === 'result')
  }

  async waitTurns(count: number, timeoutMs = 20_000): Promise<void> {
    await waitFor(() => this.results().length >= count, timeoutMs, `${count} finished turns`)
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.child.stdin?.end()
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 4_000)
    await this.exited
    clearTimeout(timer)
  }

  private write(line: unknown): void {
    this.child.stdin?.write(`${JSON.stringify(line)}\n`)
  }

  private read(chunk: string): void {
    this.buffer += chunk
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('{')) continue
      const event = JSON.parse(line) as StreamEvent
      this.events.push(event)
      if (this.attended && isQuestion(event)) this.answer(event, 'allow')
    }
  }

  /** Permission questions the window shows: asked, and neither answered here nor taken back. */
  openQuestions(): StreamEvent[] {
    const over = new Set(
      this.events.filter((e) => e.type === 'control_cancel_request').map((e) => e.request_id),
    )
    return this.events.filter((e) => isQuestion(e) && !over.has(e.request_id) && !this.answered.has(e))
  }

  /** What a click on "Yes" or "No" does. */
  answer(event: StreamEvent, behavior: 'allow' | 'deny'): void {
    this.answered.add(event)
    const { input } = event.request as { input?: unknown }
    this.write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: event.request_id,
        response:
          behavior === 'allow'
            ? { behavior, updatedInput: input }
            : { behavior, message: 'The user said no.' },
      },
    })
  }
}
