import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

// A stand-in for the Messages API, so the real `claude` binary can be driven without an account and
// without a request leaving the computer. It answers what a test's script says and keeps a log of
// everything it was asked.

export interface ApiBlock {
  type: string
  text?: string
  name?: string
  input?: unknown
  content?: unknown
  tool_use_id?: string
}
export interface ApiMessage {
  role: 'user' | 'assistant'
  content: string | ApiBlock[]
}

export interface LoggedRequest {
  method: string
  path: string
  /** Tool definitions are only sent for the agent's own loop, never for titles and other helpers. */
  main: boolean
  messages: ApiMessage[]
  system: string
}

export interface ToolCall {
  name: string
  input: Record<string, unknown>
}

/** What the model "says" next: text, tool calls, or an API error. */
export interface ModelReply {
  text?: string
  tools?: ToolCall[]
  /** Waits this long before the first byte, like a model that thinks. */
  delayMs?: number
  error?: { status: number; type: string; message: string }
}

export type ModelScript = (request: LoggedRequest) => ModelReply | Promise<ModelReply>

const textOf = (content: ApiMessage['content']): string =>
  typeof content === 'string'
    ? content
    : content
        .map((b) => b.text ?? (typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')))
        .join('\n')

/** Everything the model was shown since its own last message: the new prompt, tool results, reminders. */
export function newInput(request: LoggedRequest): string {
  const last = request.messages.findLastIndex((m) => m.role === 'assistant')
  return request.messages
    .slice(last + 1)
    .map((m) => textOf(m.content))
    .join('\n')
}

export class FakeApi {
  readonly log: LoggedRequest[] = []
  script: ModelScript = () => ({ text: 'ok' })
  private ids = 0
  private constructor(private readonly server: Server) {}

  static async start(): Promise<FakeApi> {
    const server = createServer()
    const api = new FakeApi(server)
    server.on('request', (req, res) => {
      api.serve(req, res).catch(() => res.destroy())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return api
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  /** Requests of the agent's own loop, in order. */
  turns(): LoggedRequest[] {
    return this.log.filter((r) => r.main)
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = ''
    for await (const chunk of req) raw += String(chunk)
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    const body = (raw.startsWith('{') ? JSON.parse(raw) : {}) as {
      messages?: ApiMessage[]
      system?: unknown
      tools?: unknown[]
      stream?: boolean
      model?: string
    }
    const request: LoggedRequest = {
      method: req.method ?? 'GET',
      path,
      main: path === '/v1/messages' && (body.tools?.length ?? 0) > 0,
      messages: body.messages ?? [],
      system: JSON.stringify(body.system ?? ''),
    }
    this.log.push(request)
    if (path !== '/v1/messages') {
      const known = path === '/v1/messages/count_tokens'
      return sendJson(res, known ? 200 : 404, known ? { input_tokens: 10 } : {})
    }
    const reply = request.main ? await this.script(request) : { text: 'A title' }
    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs))
    if (reply.error) {
      const { status, type, message } = reply.error
      return sendJson(res, status, { type: 'error', error: { type, message } })
    }
    const content = [
      ...(reply.text ? [{ type: 'text', text: reply.text }] : []),
      ...(reply.tools ?? []).map((t) => ({ type: 'tool_use', id: `toolu_${++this.ids}`, ...t })),
    ]
    const message = {
      id: `msg_${++this.ids}`,
      type: 'message',
      role: 'assistant',
      model: body.model ?? 'claude-test',
      stop_reason: reply.tools?.length ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 10 },
    }
    if (body.stream) sendStream(res, message, content)
    else sendJson(res, 200, { ...message, content })
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  // Errors are final: a retry with backoff would only make the tests slow.
  res.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' })
  res.end(JSON.stringify(body))
}

type Content = { type: string; text?: string; input?: unknown }

function sendStream(res: ServerResponse, message: { stop_reason: string }, content: Content[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const event = (type: string, data: Record<string, unknown>) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  event('message_start', { message: { ...message, content: [], stop_reason: null } })
  content.forEach((block, index) => {
    const isText = block.type === 'text'
    event('content_block_start', {
      index,
      content_block: isText ? { type: 'text', text: '' } : { ...block, input: {} },
    })
    event('content_block_delta', {
      index,
      delta: isText
        ? { type: 'text_delta', text: block.text }
        : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    })
    event('content_block_stop', { index })
  })
  event('message_delta', {
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: 10 },
  })
  event('message_stop', {})
  res.end()
}
