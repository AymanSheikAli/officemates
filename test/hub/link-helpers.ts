import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { type LinkInfo, MCP_PATH, TEAM_ROOM_ID } from '../../src/shared/protocol'
import { api, login, type TestHub, UiClient, waitFor } from './helpers'

export const mcpUrl = (hub: TestHub): URL => new URL(MCP_PATH, hub.url)

/** One request as an app without an MCP library would write it. */
export function postMcp(
  hub: TestHub,
  token: string | undefined,
  body: unknown,
  opts: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Response> {
  return fetch(mcpUrl(hub), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...opts.headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
}

export const rpc = (method: string, params: unknown = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params })

export const toolCall = (name: string, args: Record<string, unknown> = {}, id = 1) =>
  rpc('tools/call', { name, arguments: args }, id)

/** The JSON-RPC answer in a JSON or an event-stream response. */
export async function answerOf(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  const data = /^data: (\{.*)$/m.exec(text)?.[1]
  return JSON.parse(data ?? text).result
}

export interface NewLink {
  link: LinkInfo
  token: string
  url: string
}

/** The operator's browser: signed in, connected, and able to create links. */
export class Operator {
  private constructor(
    readonly hub: TestHub,
    readonly cookie: string,
    readonly ui: UiClient,
  ) {}

  static async signedIn(hub: TestHub): Promise<Operator> {
    const cookie = await login(hub)
    const ui = await UiClient.connect(hub, cookie)
    await ui.wait('snapshot')
    return new Operator(hub, cookie, ui)
  }

  post<T = Record<string, unknown>>(path: string, body: unknown) {
    return api<T>(this.hub, path, { body, cookie: this.cookie })
  }

  async addLink(name: string, peerTalk = false): Promise<NewLink> {
    const res = await this.post<NewLink>('/api/links', { name, peerTalk })
    if (res.status !== 200) throw new Error(`no link: ${res.text}`)
    return res.body
  }

  /** Writes to agents in the team chat; returns the message id. */
  say(text: string, ...recipients: string[]): string {
    const target = { kind: 'room' as const, roomId: TEAM_ROOM_ID }
    return this.hub.core.messaging.operatorSay(target, text, this.hub.core.now(), { recipients }).envelope.id
  }

  chat(from: string) {
    return this.ui.wait('message', (f) => f.message.from.kind === 'agent' && f.message.fromLabel === from)
  }

  deliveryState(messageId: string): string | undefined {
    return this.hub.core.delivery.progressOf([messageId]).get(messageId)?.delivery?.state
  }
}

export type Era = 'legacy' | '2026-07-28'

/** A linked app, using the real MCP client. */
export class App {
  private constructor(
    readonly client: Client,
    readonly transport: StreamableHTTPClientTransport,
  ) {}

  static async connect(hub: TestHub, token: string, era: Era = 'legacy', name = 'cursor'): Promise<App> {
    const client = new Client(
      { name, version: '1.9' },
      { versionNegotiation: { mode: era === 'legacy' ? 'legacy' : { pin: era } } },
    )
    const transport = new StreamableHTTPClientTransport(mcpUrl(hub), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
    await client.connect(transport)
    return new App(client, transport)
  }

  async tools(): Promise<string[]> {
    return (await this.client.listTools()).tools.map((t) => t.name).sort()
  }

  async call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<string> {
    const res = await this.client.callTool({ name, arguments: args }, signal ? { signal } : {})
    const [content] = res.content
    if (content?.type !== 'text') throw new Error('expected a text result')
    return content.text
  }

  close(): Promise<void> {
    return this.client.close()
  }
}

/** Resolves once a call of this agent waits for messages. */
export const waitsForMail = (hub: TestHub, agentId: string) =>
  waitFor(() => hub.core.db.getAgent(agentId)?.status.state === 'waiting', 3000, 'a waiting call')
