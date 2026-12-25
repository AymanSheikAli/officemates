import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { clientInfoFromMessage } from '../mcp/client-info'
import { OfficematesError } from '../shared/errors'
import { isTrustedHttpHost } from '../shared/hosts'
import type { HubCore } from './core'
import { FAILURE_WINDOWS } from './directory'
import { addressKey, HTTP_STATUS, isSecureRequest, originAllowed, readBody } from './http'
import { LinkContext } from './link-context'
import type { LinkCall, LinkSession } from './link-session'
import { createLinkServer } from './mcp-tools'
import { SlidingWindowLimiter } from './ratelimit'

/** Largest request a linked app may send. */
const BODY_MAX = 1024 * 1024
/** Requests in one JSON-RPC batch. Apps hardly use them, and each one may wait for messages. */
export const BATCH_MAX = 10
/**
 * How long a connection that carried messages stays open unused. Apps close theirs within two minutes, which
 * shows that they are alive. One that is still open after this belongs to a computer that is asleep or gone.
 */
const ANSWER_IDLE_MS = 3 * 60_000
/**
 * An app that hangs up this soon after an answer may have given up before the answer reached it. This is longer
 * than any round trip, and shorter than the time apps keep an unused connection.
 */
const HANG_UP_MS = 2000

const PLAIN_HTTP =
  'MCP connections over plain http work only from the computer the office runs on, or over Tailscale. Anywhere ' +
  'else others could read the token. Use the https address of the office, and replace this connection: its token ' +
  'has crossed the network in the clear.'

export interface McpEndpointOptions {
  /** Origin of the public URL, when there is one. */
  publicOrigin?: string
  /** The hub was started with --insecure: plain http is accepted from any address. */
  insecure?: boolean
}

/** A failure before the request reaches the MCP server, in the shape MCP clients expect. */
function refuse(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code: -32_000, message }, id: null })
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers })
  res.end(body)
}

function bearerToken(req: IncomingMessage): string | undefined {
  return /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}

const methodOf = (message: unknown): unknown => field(message, 'method')

const requestIdOf = (message: unknown): unknown =>
  methodOf(message) === undefined ? undefined : field(message, 'id')

const messagesIn = (body: unknown): unknown[] => (Array.isArray(body) ? body : [body])

/** The last answer on a connection. */
interface Answer {
  session: LinkSession
  call: LinkCall
  at: number
  withMessages: boolean
}

/** The request a `notifications/cancelled` message names. */
const cancelledIdOf = (message: unknown): unknown =>
  methodOf(message) === 'notifications/cancelled' ? field(field(message, 'params'), 'requestId') : undefined

/**
 * POST /mcp: MCP over HTTP for linked apps. The token names the link, so there is no session: every request is
 * served on its own, for clients of the 2025 and the 2026 protocol alike.
 */
export class McpEndpoint {
  private readonly failures = new SlidingWindowLimiter(FAILURE_WINDOWS)
  /** The request the SDK hands back when it asks for a server, and who sent it. */
  private readonly contexts = new WeakMap<Request, LinkContext>()
  /** The last answer on each connection, until the app sends its next request there. */
  private readonly answers = new WeakMap<Socket, Answer>()
  private readonly watched = new WeakSet<Socket>()
  private readonly handler = createMcpHandler(
    ({ requestInfo }) => {
      const ctx = requestInfo && this.contexts.get(requestInfo)
      if (!ctx) throw new Error('MCP request without a link')
      return createLinkServer(ctx)
    },
    { onerror: (e) => this.core.log.debug('mcp request refused', { error: e.message }) },
  )

  constructor(
    private readonly core: HubCore,
    private readonly opts: McpEndpointOptions = {},
  ) {
    core.links.onToolsChanged = () => this.handler.notify.toolsChanged()
    core.addHousekeeper((now) => this.failures.prune(now))
  }

  async close(): Promise<void> {
    this.core.links.endAllCalls()
    await this.handler.close()
  }

  async handle(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    if (req.method !== 'POST') return refuse(res, 405, 'Method not allowed.', { Allow: 'POST' })
    const { publicOrigin } = this.opts
    if (req.headers.origin !== undefined && !originAllowed(req, publicOrigin)) {
      return refuse(res, 403, 'Requests from other websites are refused.')
    }
    if (!this.opts.insecure && !isSecureRequest(req, publicOrigin !== undefined) && !isTrustedHttpHost(ip)) {
      this.core.anonAudit.record('link.fail', ip, null, { reason: 'plain-http' }, this.core.now())
      return refuse(res, 403, PLAIN_HTTP)
    }
    const token = bearerToken(req)
    if (token === undefined) return this.refuseToken(res, ip, 'missing')
    const link = this.core.links.authenticate(token)
    if (!link) return this.refuseToken(res, ip, 'unknown')

    try {
      const session = this.core.links.session(link)
      const call = session.open(`${ip} ${req.headers['user-agent'] ?? ''}`)
      // Whoever goes on using a connection has read the answer before.
      if (this.answers.delete(req.socket)) session.hangsUp = false
      res.once('finish', () => {
        const withMessages = session.close(call, res.statusCode === 200)
        this.watch(req.socket, { session, call, at: this.core.now(), withMessages })
      })
      res.once('close', () => session.close(call, false))
      const message = await this.message(req)
      // A connection that broke just before this call is reported in the same turn of the event loop, and must
      // be known before the call can count as the sign that its answer arrived.
      await new Promise((resolve) => setImmediate(resolve))
      this.admit(session, call, message)
      // The operator may have changed or removed the link while the request came in.
      const current = this.core.links.authenticate(token)
      if (!current || call.signal.aborted) return this.refuseEnded(res)
      this.core.links.used(current, clientInfoFromMessage(messagesIn(message)[0]))
      await this.serve(req, res, new LinkContext(this.core, current, session, call), message)
    } catch (e) {
      if (!(e instanceof OfficematesError)) throw e
      refuse(res, HTTP_STATUS[e.code], e.message, e.code === 'rate_limited' ? { 'Retry-After': '5' } : {})
    }
  }

  /** What a request means for the other calls of the link, and whether it may go ahead. */
  private admit(session: LinkSession, call: LinkCall, message: unknown): void {
    const messages = messagesIn(message)
    call.requestIds = messages.map(requestIdOf).filter((id) => id !== undefined)
    call.listening = messages.some((m) => methodOf(m) === 'subscriptions/listen')
    for (const id of messages.map(cancelledIdOf)) if (id !== undefined) session.cancel(id, call.client)
    if (messages.length > BATCH_MAX) {
      throw new OfficematesError('bad_request', `a batch may hold at most ${BATCH_MAX} requests`)
    }
    session.chargeBatch(messages.length - 1)
    if (messages.some((m) => methodOf(m) === 'tools/call')) session.settleAnswered(call)
  }

  /**
   * An answer was written, which only means that the operating system took it. How the connection ends before
   * the app calls again says whether the app may have missed it.
   */
  private watch(socket: Socket, answer: Answer): void {
    this.answers.set(socket, answer)
    // Node would close it after a few seconds, long before a broken connection shows.
    if (answer.withMessages) socket.setTimeout(ANSWER_IDLE_MS)
    if (socket.readableEnded) this.ended(socket, false)
    if (this.watched.has(socket)) return
    this.watched.add(socket)
    socket.once('end', () => this.ended(socket, false))
    socket.once('error', () => this.ended(socket, true))
    socket.on('timeout', () => this.ended(socket, true))
  }

  /**
   * The app hung up, or the connection broke. A quick goodbye looks the same from an app that has read the
   * answer and from one that gave up a moment before it came. Only an app that always closes its connection
   * after an answer is taken to have read it.
   */
  private ended(socket: Socket, broken: boolean): void {
    const answer = this.answers.get(socket)
    if (!answer) return
    this.answers.delete(socket)
    const { session, call, at, withMessages } = answer
    const soon = this.core.now() - at < HANG_UP_MS
    if (!withMessages) {
      session.hangsUp = soon
      return
    }
    const missed = soon ? !session.hangsUp : broken
    if (missed) session.lose(call)
  }

  /** The call was ended before there was an answer. */
  private refuseEnded(res: ServerResponse): void {
    // The app went away itself.
    if (res.destroyed) return
    if (this.core.closed) refuse(res, 503, 'The hub is stopping.')
    else refuse(res, 410, 'This call was cancelled, or its MCP connection was changed or removed.')
  }

  /** Counted per address. A valid token is never held up by the failures of others behind the same address. */
  private refuseToken(res: ServerResponse, ip: string, reason: string): void {
    const now = this.core.now()
    const address = addressKey(ip)
    const wait = this.failures.retryAfter(address, now)
    if (wait > 0) {
      refuse(res, 429, 'Too many requests without a valid token; try again later.', {
        'Retry-After': String(Math.ceil(wait / 1000)),
      })
      return
    }
    this.failures.hit(address, now)
    this.core.anonAudit.record('link.fail', ip, null, { reason }, now)
    refuse(res, 401, 'This hub needs the token of an MCP connection (Authorization: Bearer omk_...).', {
      'WWW-Authenticate': 'Bearer',
    })
  }

  private async message(req: IncomingMessage): Promise<unknown> {
    const body = await readBody(req, BODY_MAX)
    try {
      return JSON.parse(body.toString('utf8'))
    } catch {
      throw new OfficematesError('bad_request', 'the request body is not valid JSON')
    }
  }

  private async serve(req: IncomingMessage, res: ServerResponse, ctx: LinkContext, message: unknown) {
    const { signal } = ctx.call
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    }
    // The body is handed over parsed, so the request itself goes without one.
    const request = new Request('http://hub.invalid/mcp', { method: 'POST', headers, signal })
    this.contexts.set(request, ctx)
    const ended = new Promise<undefined>((resolve) => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
      if (signal.aborted) resolve(undefined)
    })
    const response = await Promise.race([this.handler.fetch(request, { parsedBody: message }), ended])
    if (!response) return this.refuseEnded(res)
    res.writeHead(response.status, Object.fromEntries(response.headers))
    const reader = response.body?.getReader()
    for (;;) {
      const chunk = await Promise.race([reader?.read(), ended])
      if (!chunk || chunk.done) break
      if (!res.write(chunk.value)) await Promise.race([drained(res), ended])
    }
    if (signal.aborted) {
      await reader?.cancel().catch(() => {})
      res.destroy()
    } else res.end()
  }
}

const drained = (res: ServerResponse): Promise<undefined> =>
  new Promise((resolve) => res.once('drain', () => resolve(undefined)))
