import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { OfficematesError } from '../shared/errors'
import { joinCommandFor } from '../shared/hosts'
import { LIMITS } from '../shared/limits'
import { ArtifactNameSchema, DeviceIdSchema, RoomIdSchema, SigSchema } from '../shared/protocol'
import type { HubCore } from './core'
import { PairRequestSchema } from './directory'
import {
  clientIp,
  isSecureRequest,
  originAllowed,
  readJsonBody,
  securityHeaders,
  selfOrigin,
  sendError,
  sendJson,
} from './http'
import { meetingMinutes } from './minutes'
import { clearedSessionCookie, sessionCookie } from './operator-auth'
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
      .max(LIMITS.INVITE_TTL_MAX_MS / 60_000)
      .optional(),
  })
  .strict()
const RenameSchema = z.object({ name: z.string().min(1).max(100) }).strict()

export interface RouteDeps {
  core: HubCore
  statics: StaticFiles
  publicUrl?: string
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

export function createRequestHandler(deps: RouteDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { core, statics } = deps
  const publicOrigin = deps.publicUrl ? new URL(deps.publicUrl).origin.toLowerCase() : undefined
  const headers = securityHeaders(publicOrigin?.startsWith('https:') ?? false)

  const requireOrigin = (ctx: Ctx) => {
    if (!originAllowed(ctx.req, publicOrigin))
      throw new OfficematesError('forbidden', 'cross-origin request refused')
  }
  const requireSession = (ctx: Ctx) => {
    if (!core.auth.session(ctx.req.headers.cookie))
      throw new OfficematesError('unauthorized', 'login required')
  }
  /** Mutations: same-origin Origin header and a valid session cookie. */
  const operatorMutation = (ctx: Ctx) => {
    requireOrigin(ctx)
    requireSession(ctx)
  }

  async function api(ctx: Ctx): Promise<void> {
    const { req, res, url } = ctx
    const method = req.method ?? 'GET'
    const path = url.pathname
    let m: RegExpExecArray | null

    if (path === '/api/session' && method === 'GET') {
      const { publicKey: _publicKey, ...hub } = core.hubInfo()
      return sendJson(res, 200, {
        authenticated: !!core.auth.session(req.headers.cookie),
        hub,
        demo: core.demo,
      })
    }

    if (path === '/api/login' && method === 'POST') {
      // No session yet, but a browser login must still come from our own pages.
      if (req.headers.origin !== undefined) requireOrigin(ctx)
      const body = parse(LoginSchema, await readJsonBody(req, LIMITS.HTTP_BODY_SMALL))
      const session = core.auth.login(body.token, ctx.ip)
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': sessionCookie(session.token, isSecureRequest(req, publicOrigin !== undefined)) },
      )
    }

    if (path === '/api/logout' && method === 'POST') {
      requireOrigin(ctx)
      core.auth.logout(req.headers.cookie)
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': clearedSessionCookie(isSecureRequest(req, publicOrigin !== undefined)) },
      )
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
      operatorMutation(ctx)
      const body = parse(InviteSchema, await readJsonBody(req, LIMITS.HTTP_BODY_MAX))
      const opts: { autoApprove?: boolean; ttlMs?: number } = {}
      if (body.autoApprove !== undefined) opts.autoApprove = body.autoApprove
      if (body.ttlMinutes !== undefined) opts.ttlMs = body.ttlMinutes * 60_000
      const invite = core.directory.createInvite(opts, 'operator')
      const hubUrl = deps.publicUrl?.replace(/\/+$/, '') ?? selfOrigin(req, publicOrigin !== undefined) ?? ''
      return sendJson(res, 200, {
        code: invite.display,
        expiresAt: invite.expiresAt,
        joinCommand: joinCommandFor(hubUrl, invite.display),
      })
    }

    if (path === '/api/machines' && method === 'GET') {
      requireSession(ctx)
      return sendJson(res, 200, { machines: core.db.listDevices().map((d) => core.machineView(d)) })
    }

    m = /^\/api\/machines\/([^/]+)\/(approve|revoke|rename|clear-queue)$/.exec(path)
    if (m && method === 'POST') {
      operatorMutation(ctx)
      const id = DeviceIdSchema.safeParse(m[1])
      if (!id.success || !core.db.getDevice(id.data))
        throw new OfficematesError('not_found', 'unknown machine')
      const action = m[2]
      if (action === 'approve')
        return sendJson(res, 200, { machine: core.directory.approve(id.data, 'operator') })
      if (action === 'revoke')
        return sendJson(res, 200, { machine: core.directory.revoke(id.data, 'operator') })
      if (action === 'clear-queue')
        return sendJson(res, 200, { cleared: core.messaging.clearQueue(id.data, 'operator') })
      const body = parse(RenameSchema, await readJsonBody(req, LIMITS.HTTP_BODY_MAX))
      return sendJson(res, 200, { machine: core.directory.rename(id.data, body.name, 'operator') })
    }

    m = /^\/api\/artifacts\/([^/]+)$/.exec(path)
    if (m && (method === 'GET' || method === 'DELETE')) {
      if (method === 'DELETE') operatorMutation(ctx)
      else requireSession(ctx)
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
        return sendJson(res, 200, { deleted: core.artifacts.remove(name.data, version, 'operator') })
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
    const label = (memberId: string) =>
      memberId.startsWith('o_') ? 'operator' : (handles(memberId) ?? memberId)
    const createdBy = room.createdBy.kind === 'agent' ? label(room.createdBy.agentId) : room.createdBy.kind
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
    const ctx: Ctx = { req, res, url, ip: clientIp(req, publicOrigin !== undefined) }
    const method = req.method ?? 'GET'
    const path = url.pathname
    if (path === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD')
        throw new OfficematesError('bad_request', 'method not allowed')
      return sendJson(res, 200, { ok: true, version: core.version })
    }
    if (path === '/api' || path.startsWith('/api/')) return api(ctx)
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
