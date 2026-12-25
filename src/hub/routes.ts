import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { OfficematesError } from '../shared/errors'
import { isTrustedHttpHost, joinCommandFor } from '../shared/hosts'
import { ID_PATTERNS } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import { PERSON } from '../shared/operator-name'
import {
  ArtifactNameSchema,
  DeviceIdSchema,
  MCP_PATH,
  PAGE_KEY_HEADER,
  RoomIdSchema,
  SigSchema,
} from '../shared/protocol'
import { DEVICE_LINK_TTL_MS, issueInvite, issueLoginLink } from './admin'
import type { HubCore } from './core'
import type { SessionRow } from './db'
import { PairRequestSchema } from './directory'
import { parseHistoryQuery } from './history'
import {
  clientIp,
  hostnameOf,
  isSecureRequest,
  originAllowed,
  readJsonBody,
  securityHeaders,
  selfOrigin,
  sendError,
  sendJson,
} from './http'
import { OFFICE_INVITE_TTL_MAX_MS } from './invites'
import type { McpEndpoint } from './mcp-endpoint'
import { meetingMinutes } from './minutes'
import { clearedSessionCookie, OPEN_LINKS_MAX, requestCredentials, sessionCookie } from './operator-auth'
import type { StaticFiles } from './static'
import { uiMessage } from './views'

const LoginSchema = z.object({ token: z.string().min(1).max(256) }).strict()
const InviteSchema = z
  .object({
    autoApprove: z.boolean().optional(),
    ttlMinutes: z
      .number()
      .int()
      .min(1)
      .max(OFFICE_INVITE_TTL_MAX_MS / 60_000)
      .optional(),
  })
  .strict()
const RenameSchema = z.object({ name: z.string().min(1).max(100) }).strict()
const LinkCreateSchema = z
  .object({ name: z.string().min(1).max(100), peerTalk: z.boolean().optional() })
  .strict()
const LinkUpdateSchema = z.object({ peerTalk: z.boolean() }).strict()
const EmptySchema = z.object({}).strict()
const SessionIdSchema = z.string().regex(/^s_[0-9a-z]{12}$/)
const InviteIdSchema = z.string().regex(/^[0-9a-f]{16}$/)
const LinkIdSchema = z.string().regex(ID_PATTERNS.link)

/** Why a sign-in over plain http from another network is refused. */
export const PLAIN_HTTP_LOGIN =
  'Signing in over plain http works only on the computer the office runs on, or over Tailscale. Anywhere else ' +
  'others could read the link and the session cookie. The office cancelled this link. Open its https address ' +
  'with a new link from `officemates hub login-link`.'

const PAGE_TOO_OLD = 'This page is older than the office. Reload it, then sign in. The link still works.'

export interface RouteDeps {
  core: HubCore
  statics: StaticFiles
  mcp: McpEndpoint
  publicUrl?: string
  /** The hub was started with --insecure: plain-http sign-ins from any address are accepted. */
  insecure?: boolean
}

interface Ctx {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  ip: string
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value)
  if (!r.success) {
    const issue = r.error.issues[0]
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    throw new OfficematesError('bad_request', `${where}${issue?.message ?? 'invalid request'}`)
  }
  return r.data
}

function pathId<T>(schema: z.ZodType<T>, raw: string | undefined, what: string): T {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw ?? '')
  } catch {
    throw new OfficematesError('not_found', `unknown ${what}`)
  }
  const r = schema.safeParse(decoded)
  if (!r.success) throw new OfficematesError('not_found', `unknown ${what}`)
  return r.data
}

function userAgentOf(req: IncomingMessage): string | undefined {
  const ua = req.headers['user-agent']
  return typeof ua === 'string' ? ua : undefined
}

export function createRequestHandler(deps: RouteDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { core, statics, mcp } = deps
  const publicOrigin = deps.publicUrl ? new URL(deps.publicUrl).origin.toLowerCase() : undefined
  const behindProxy = publicOrigin !== undefined
  const publicHttpsHost =
    publicOrigin?.startsWith('https:') && deps.publicUrl
      ? hostnameOf(new URL(deps.publicUrl).host)
      : undefined
  const headers = securityHeaders(publicHttpsHost !== undefined)

  const requireOrigin = (ctx: Ctx) => {
    if (!originAllowed(ctx.req, publicOrigin))
      throw new OfficematesError('forbidden', 'cross-origin request refused')
  }
  const sessionOf = ({ req, ip }: Ctx): SessionRow | undefined =>
    core.auth.session(requestCredentials(req.headers), { ip, userAgent: userAgentOf(req) })
  const requireSession = (ctx: Ctx): SessionRow => {
    const s = sessionOf(ctx)
    if (!s) throw new OfficematesError('unauthorized', 'login required')
    return s
  }
  /** Mutations: same-origin Origin header and a valid session. */
  const operatorMutation = (ctx: Ctx): SessionRow => {
    requireOrigin(ctx)
    return requireSession(ctx)
  }
  /** Runs an operator action so that its audit rows name the session and the address. */
  const asOperator = <T>(s: SessionRow, ctx: Ctx, fn: () => T): T =>
    core.auth.as({ session: s.sid, ip: ctx.ip }, fn)
  /**
   * The cookie is Secure when the request came over TLS, or when the browser asked for the https public
   * address (a proxy that forgets X-Forwarded-Proto must not leave the cookie readable over http).
   */
  const cookieSecure = (req: IncomingMessage): boolean => {
    if (isSecureRequest(req, behindProxy)) return true
    const host = req.headers.host
    return publicHttpsHost !== undefined && typeof host === 'string' && hostnameOf(host) === publicHttpsHost
  }
  /** Where links and join commands point: the public URL, or the address this request came to. */
  const baseUrl = (req: IncomingMessage): string =>
    deps.publicUrl?.replace(/\/+$/, '') ?? selfOrigin(req, behindProxy) ?? ''

  async function api(ctx: Ctx): Promise<void> {
    const { req, res, url } = ctx
    const method = req.method ?? 'GET'
    const path = url.pathname
    let m: RegExpExecArray | null

    if (path === '/api/session' && method === 'GET') {
      const signedIn = sessionOf(ctx) !== undefined
      const { publicKey: _publicKey, version, ...hub } = core.hubInfo()
      // The exact version helps target a known bug; only operators need it.
      return sendJson(res, 200, {
        authenticated: signedIn,
        hub: signedIn ? { ...hub, version } : hub,
        demo: core.demo,
      })
    }

    if (path === '/api/login' && method === 'POST') {
      // No session yet, but a browser login must still come from our own pages.
      if (req.headers.origin !== undefined) {
        requireOrigin(ctx)
        // Before the link is spent: such a page cannot use the page key it gets, and would be signed out again.
        if (req.headers[PAGE_KEY_HEADER] === undefined) throw new OfficematesError('conflict', PAGE_TOO_OLD)
      }
      const body = parse(LoginSchema, await readJsonBody(req, LIMITS.HTTP_BODY_SMALL))
      if (!deps.insecure && !isSecureRequest(req, behindProxy) && !isTrustedHttpHost(ctx.ip)) {
        // The token crossed a network others can read: it must not work later over a safe channel either.
        const cancelled = core.auth.cancelLink(body.token, 'plain-http')
        core.anonAudit.record('login.fail', ctx.ip, null, { reason: 'plain-http', cancelled }, core.now())
        throw new OfficematesError('forbidden', PLAIN_HTTP_LOGIN)
      }
      const session = core.auth.login(body.token, { ip: ctx.ip, userAgent: userAgentOf(req) })
      return sendJson(
        res,
        200,
        { ok: true, pageKey: session.pageKey },
        { 'Set-Cookie': sessionCookie(session.token, cookieSecure(req)) },
      )
    }

    if (path === '/api/logout' && method === 'POST') {
      requireOrigin(ctx)
      core.auth.logout(requestCredentials(req.headers), { ip: ctx.ip })
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearedSessionCookie(cookieSecure(req)) })
    }

    if (path === '/api/sessions' && method === 'GET') {
      const s = requireSession(ctx)
      return sendJson(res, 200, { sessions: core.auth.list(s) })
    }

    if (path === '/api/sessions/sign-out-others' && method === 'POST') {
      const s = operatorMutation(ctx)
      parse(EmptySchema, await readJsonBody(req, LIMITS.HTTP_BODY_SMALL))
      return sendJson(res, 200, { signedOut: asOperator(s, ctx, () => core.auth.signOutOthers(s)) })
    }

    m = /^\/api\/sessions\/([^/]+)\/sign-out$/.exec(path)
    if (m && method === 'POST') {
      const s = operatorMutation(ctx)
      const sid = pathId(SessionIdSchema, m[1], 'session')
      parse(EmptySchema, await readJsonBody(req, LIMITS.HTTP_BODY_SMALL))
      if (!asOperator(s, ctx, () => core.auth.signOut(sid)))
        throw new OfficematesError('not_found', 'unknown session')
      const own = sid === s.sid
      return sendJson(
        res,
        200,
        { ok: true },
        own ? { 'Set-Cookie': clearedSessionCookie(cookieSecure(req)) } : {},
      )
    }

    if (path === '/api/login-links' && method === 'POST') {
      const s = operatorMutation(ctx)
      parse(EmptySchema, await readJsonBody(req, LIMITS.HTTP_BODY_SMALL))
      const now = core.now()
      if (core.db.countOpenLoginLinks(now) >= OPEN_LINKS_MAX) {
        throw new OfficematesError(
          'conflict',
          `There are already ${OPEN_LINKS_MAX} unused sign-in links. Wait 10 minutes for them to expire, or ` +
            'cancel them all with `officemates hub sign-out-all` on the computer the office runs on.',
        )
      }
      const link = issueLoginLink(core.db, {
        ttlMs: DEVICE_LINK_TTL_MS,
        actor: 'operator',
        now,
        detail: { session: s.sid, ip: ctx.ip },
      })
      return sendJson(res, 200, {
        url: `${baseUrl(req)}/login#t=${encodeURIComponent(link.token)}`,
        expiresAt: link.expiresAt,
      })
    }

    if (path === '/api/pair' && method === 'POST') {
      const body = parse(PairRequestSchema, await readJsonBody(req, LIMITS.HTTP_BODY_SMALL))
      return sendJson(res, 200, core.directory.pair(body, ctx.ip))
    }

    m = /^\/api\/pair\/([^/]+)$/.exec(path)
    if (m && method === 'GET') {
      const deviceId = parse(DeviceIdSchema, m[1])
      const ts = Number(url.searchParams.get('ts'))
      if (!Number.isSafeInteger(ts)) throw new OfficematesError('bad_request', 'ts is required')
      const sig = parse(SigSchema, url.searchParams.get('sig') ?? '')
      return sendJson(res, 200, { status: core.directory.pairStatus(deviceId, ts, sig) })
    }

    if (path === '/api/invites' && method === 'POST') {
      const s = operatorMutation(ctx)
      const body = parse(InviteSchema, await readJsonBody(req, LIMITS.HTTP_BODY_MAX))
      const opts: { autoApprove?: boolean; ttlMs?: number } = {}
      if (body.autoApprove !== undefined) opts.autoApprove = body.autoApprove
      if (body.ttlMinutes !== undefined) opts.ttlMs = body.ttlMinutes * 60_000
      const invite = issueInvite(core.db, opts, 'operator', core.now(), { session: s.sid, ip: ctx.ip })
      return sendJson(res, 200, {
        id: invite.id,
        code: invite.display,
        expiresAt: invite.expiresAt,
        autoApprove: invite.autoApprove,
        joinCommand: joinCommandFor(baseUrl(req), invite.display),
      })
    }

    if (path === '/api/invites' && method === 'GET') {
      requireSession(ctx)
      const invites = core.db.listOpenInvites(core.now()).map((i) => ({
        id: i.id,
        createdAt: i.createdAt,
        expiresAt: i.expiresAt,
        autoApprove: i.autoApprove,
        createdBy: i.createdBy,
      }))
      return sendJson(res, 200, { invites })
    }

    m = /^\/api\/invites\/([^/]+)\/revoke$/.exec(path)
    if (m && method === 'POST') {
      const s = operatorMutation(ctx)
      const id = pathId(InviteIdSchema, m[1], 'invite')
      parse(EmptySchema, await readJsonBody(req, LIMITS.HTTP_BODY_SMALL))
      if (!core.db.deleteOpenInvite(id)) throw new OfficematesError('not_found', 'unknown or used invite')
      asOperator(s, ctx, () => core.audit('operator', 'invite.revoke', id))
      return sendJson(res, 200, { ok: true })
    }

    if (path === '/api/machines' && method === 'GET') {
      requireSession(ctx)
      return sendJson(res, 200, { machines: core.db.listDevices().map((d) => core.machineView(d)) })
    }

    m = /^\/api\/machines\/([^/]+)\/(approve|revoke|rename|clear-queue)$/.exec(path)
    if (m && method === 'POST') {
      const s = operatorMutation(ctx)
      const id = DeviceIdSchema.safeParse(m[1])
      if (!id.success || !core.db.getDevice(id.data))
        throw new OfficematesError('not_found', 'unknown computer')
      const deviceId = id.data
      const action = m[2]
      if (action === 'approve')
        return sendJson(res, 200, {
          machine: asOperator(s, ctx, () => core.directory.approve(deviceId, 'operator')),
        })
      if (action === 'revoke')
        return sendJson(res, 200, {
          machine: asOperator(s, ctx, () => core.directory.revoke(deviceId, 'operator')),
        })
      if (action === 'clear-queue')
        return sendJson(res, 200, {
          cleared: asOperator(s, ctx, () => core.delivery.clearQueue(deviceId, 'operator')),
        })
      const body = parse(RenameSchema, await readJsonBody(req, LIMITS.HTTP_BODY_MAX))
      return sendJson(res, 200, {
        machine: asOperator(s, ctx, () => core.directory.rename(deviceId, body.name, 'operator')),
      })
    }

    if (path === '/api/links' && method === 'GET') {
      requireSession(ctx)
      return sendJson(res, 200, { links: core.links.list() })
    }

    if (path === '/api/links' && method === 'POST') {
      const s = operatorMutation(ctx)
      const { name, peerTalk = false } = parse(
        LinkCreateSchema,
        await readJsonBody(req, LIMITS.HTTP_BODY_SMALL),
      )
      const { link, token } = asOperator(s, ctx, () => core.links.create({ name, peerTalk }))
      return sendJson(res, 200, { link, token, url: `${baseUrl(req)}${MCP_PATH}` })
    }

    m = /^\/api\/links\/([^/]+)(\/revoke)?$/.exec(path)
    if (m && method === 'POST') {
      const s = operatorMutation(ctx)
      const id = pathId(LinkIdSchema, m[1], 'connection')
      const body = await readJsonBody(req, LIMITS.HTTP_BODY_SMALL)
      if (m[2]) {
        parse(EmptySchema, body)
        asOperator(s, ctx, () => core.links.revoke(id))
        return sendJson(res, 200, { ok: true })
      }
      const { peerTalk } = parse(LinkUpdateSchema, body)
      return sendJson(res, 200, { link: asOperator(s, ctx, () => core.links.setPeerTalk(id, peerTalk)) })
    }

    if (path === '/api/messages' && method === 'GET') {
      requireSession(ctx)
      return sendJson(res, 200, core.history.page(parseHistoryQuery(url.searchParams)))
    }

    m = /^\/api\/artifacts\/([^/]+)$/.exec(path)
    if (m && (method === 'GET' || method === 'DELETE')) {
      const s = method === 'DELETE' ? operatorMutation(ctx) : requireSession(ctx)
      let raw: string
      try {
        raw = decodeURIComponent(m[1] as string)
      } catch {
        throw new OfficematesError('not_found', 'unknown artifact')
      }
      const name = ArtifactNameSchema.safeParse(raw)
      if (!name.success) throw new OfficematesError('not_found', 'unknown artifact')
      const v = url.searchParams.get('version')
      let version: number | undefined
      if (v !== null) {
        if (!/^\d{1,9}$/.test(v) || Number(v) < 1)
          throw new OfficematesError('bad_request', 'invalid version')
        version = Number(v)
      }
      if (method === 'DELETE')
        return sendJson(res, 200, {
          deleted: asOperator(s, ctx, () => core.artifacts.remove(name.data, version, 'operator')),
        })
      return sendJson(res, 200, core.artifacts.get(name.data, version))
    }

    m = /^\/api\/meetings\/([^/]+)\/export$/.exec(path)
    if (m && method === 'GET') {
      requireSession(ctx)
      return exportMeeting(ctx, m[1] as string)
    }

    if (path === '/api/audit' && method === 'GET') {
      requireSession(ctx)
      const limitRaw = Number(url.searchParams.get('limit') ?? 100)
      const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 100
      const beforeRaw = url.searchParams.get('before')
      const before = beforeRaw !== null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined
      // Only rows added since the last check are hashed here (a bounded step); a full re-verification
      // runs in the background when asked for with ?verify=full.
      if (url.searchParams.get('verify') === 'full') core.auditChain.restart()
      if (!core.auditChain.step()) core.auditChain.catchUp()
      const chain = core.auditChain.status()
      return sendJson(res, 200, {
        rows: core.db.listAudit(limit, before),
        chainOk: chain.ok,
        ...(chain.brokenAt !== undefined ? { brokenAt: chain.brokenAt } : {}),
        head: chain.head,
        verified: chain.verified,
      })
    }

    throw new OfficematesError('not_found', 'no such endpoint')
  }

  function exportMeeting(ctx: Ctx, rawId: string): void {
    const id = RoomIdSchema.safeParse(rawId)
    const room = id.success ? core.db.getRoom(id.data) : undefined
    if (room?.kind !== 'meeting') throw new OfficematesError('not_found', 'unknown meeting')
    const handles = core.handleLookup()
    const info = { kind: room.kind, topic: room.topic }
    const messages = core.db.listRoomMessages(room.id).map((m) => uiMessage(m, info, handles))
    const label = (memberId: string) => (memberId.startsWith('o_') ? PERSON : (handles(memberId) ?? memberId))
    const createdBy = room.createdBy.kind === 'agent' ? label(room.createdBy.agentId) : PERSON
    const text = meetingMinutes({
      meeting: core.meetingView(room),
      messages,
      artifacts: core.db.listRoomArtifacts(room.id),
      label,
      createdByLabel: createdBy,
    })
    const body = Buffer.from(text)
    ctx.res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Length': body.length,
      'Content-Disposition': `attachment; filename="meeting-${room.id}.md"`,
      'Cache-Control': 'no-store',
    })
    ctx.res.end(body)
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://hub.invalid')
    } catch {
      throw new OfficematesError('bad_request', 'invalid URL')
    }
    const ctx: Ctx = { req, res, url, ip: clientIp(req, behindProxy) }
    const method = req.method ?? 'GET'
    const path = url.pathname
    if (path === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD')
        throw new OfficematesError('bad_request', 'method not allowed')
      return sendJson(res, 200, { ok: true })
    }
    if (path === '/api' || path.startsWith('/api/')) return api(ctx)
    if (path === MCP_PATH) return mcp.handle(req, res, ctx.ip)
    if (path === '/ws' || path.startsWith('/ws/')) {
      return sendJson(res, 426, {
        error: { code: 'bad_request', message: 'this endpoint expects a WebSocket' },
      })
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(
        res,
        405,
        { error: { code: 'bad_request', message: 'method not allowed' } },
        { Allow: 'GET, HEAD' },
      )
    }
    return statics.serve(req, res, path)
  }

  return (req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!(e instanceof OfficematesError)) {
        core.log.error('request failed', { url: req.url, error: e instanceof Error ? e.message : String(e) })
      }
      sendError(res, e)
      if (e instanceof OfficematesError && e.code === 'too_large') res.on('finish', () => req.destroy())
    })
  }
}
