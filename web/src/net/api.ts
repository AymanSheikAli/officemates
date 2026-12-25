// Typed REST helpers on top of a transport. Responses are validated with the shared zod schemas.

import { z } from 'zod'
import {
  ArtifactMetaSchema,
  type HistoryPage,
  HistoryPageSchema,
  type LinkInfo,
  LinkInfoSchema,
  type MachineInfo,
  MachineInfoSchema,
} from '../../../src/shared/protocol'
import { type ChatView, historyQuery } from '../chat/views'
import { rememberPageKey } from './page-key'
import type { RestResult, Transport } from './transport'

export const SessionSchema = z.object({
  authenticated: z.boolean(),
  /** The exact version only comes with a session. */
  hub: z.object({ id: z.string(), name: z.string(), version: z.string().optional() }),
  demo: z.boolean().optional(),
})
export type Session = z.infer<typeof SessionSchema>

export const InviteSchema = z.object({ code: z.string(), expiresAt: z.number(), joinCommand: z.string() })
export type Invite = z.infer<typeof InviteSchema>

/** An invite that can still be used; the code itself is never shown again. */
export const OpenInviteSchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
  autoApprove: z.boolean(),
  createdBy: z.string(),
})
export type OpenInvite = z.infer<typeof OpenInviteSchema>

/** A signed-in browser. */
export const SignedInSchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  lastSeenAt: z.number(),
  expiresAt: z.number(),
  address: z.string().nullable(),
  browser: z.string().nullable(),
  current: z.boolean(),
})
export type SignedIn = z.infer<typeof SignedInSchema>

export const LoginLinkSchema = z.object({ url: z.string(), expiresAt: z.number() })
export type LoginLink = z.infer<typeof LoginLinkSchema>

export const ArtifactResponseSchema = z.object({ artifact: ArtifactMetaSchema, content: z.string() })
export type ArtifactResponse = z.infer<typeof ArtifactResponseSchema>

export const AuditRowSchema = z.object({
  seq: z.number(),
  ts: z.number(),
  actor: z.string(),
  action: z.string(),
  target: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
  prevHash: z.string().optional(),
  hash: z.string().optional(),
})
export type AuditRow = z.infer<typeof AuditRowSchema>
export const AuditSchema = z.object({
  rows: z.array(AuditRowSchema),
  chainOk: z.boolean(),
  brokenAt: z.number().optional(),
})
export type Audit = z.infer<typeof AuditSchema>

/** A new connection for an app. The token is shown this once. */
export const NewLinkSchema = z.object({ link: LinkInfoSchema, token: z.string(), url: z.string() })
export type NewLink = z.infer<typeof NewLinkSchema>

const DoneSchema = z.object({ ok: z.boolean() })
const SignedInNowSchema = z.object({ ok: z.boolean(), pageKey: z.string() })
const MachineSchema = z.object({ machine: MachineInfoSchema })

export interface Result<T> {
  ok: boolean
  data: T | null
  error: string | null
  status: number
}

function checked<T>(r: RestResult<unknown>, schema: z.ZodType<T>): Result<T> {
  if (!r.ok)
    return { ok: false, data: null, error: r.error?.message ?? 'The request failed.', status: r.status }
  const p = schema.safeParse(r.data)
  if (!p.success)
    return {
      ok: false,
      data: null,
      error: 'The office sent an answer this page does not understand. Reload the page.',
      status: r.status,
    }
  return { ok: true, data: p.data, error: null, status: r.status }
}

const part = encodeURIComponent

export class Api {
  constructor(private readonly t: Transport) {}

  private async get<T>(path: string, schema: z.ZodType<T>): Promise<Result<T>> {
    return checked(await this.t.request('GET', path), schema)
  }

  private async post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<Result<T>> {
    return checked(await this.t.request('POST', path, body), schema)
  }

  // ---------- signing in ----------

  session(): Promise<Result<Session>> {
    return this.get('/api/session', SessionSchema)
  }

  async login(token: string): Promise<Result<{ ok: boolean }>> {
    const r = await this.post('/api/login', { token }, SignedInNowSchema)
    if (r.data) rememberPageKey(r.data.pageKey)
    return r
  }

  async logout(): Promise<Result<{ ok: boolean }>> {
    const r = await this.post('/api/logout', {}, DoneSchema)
    // The simulated hub shares its address with a real one, whose key has to stay.
    if (r.ok && this.t.mode === 'live') rememberPageKey(null)
    return r
  }

  sessions(): Promise<Result<{ sessions: SignedIn[] }>> {
    return this.get('/api/sessions', z.object({ sessions: z.array(SignedInSchema) }))
  }

  signOutSession(id: string): Promise<Result<{ ok: boolean }>> {
    return this.post(`/api/sessions/${part(id)}/sign-out`, {}, DoneSchema)
  }

  signOutOthers(): Promise<Result<{ signedOut: number }>> {
    return this.post('/api/sessions/sign-out-others', {}, z.object({ signedOut: z.number() }))
  }

  /** A sign-in link for another device: works once, expires in 10 minutes. */
  loginLink(): Promise<Result<LoginLink>> {
    return this.post('/api/login-links', {}, LoginLinkSchema)
  }

  // ---------- computers ----------

  invites(): Promise<Result<{ invites: OpenInvite[] }>> {
    return this.get('/api/invites', z.object({ invites: z.array(OpenInviteSchema) }))
  }

  invite(opts: { autoApprove?: boolean; ttlMinutes?: number }): Promise<Result<Invite>> {
    return this.post('/api/invites', opts, InviteSchema)
  }

  revokeInvite(id: string): Promise<Result<{ ok: boolean }>> {
    return this.post(`/api/invites/${part(id)}/revoke`, {}, DoneSchema)
  }

  machine(id: string, action: 'approve' | 'revoke'): Promise<Result<{ machine: MachineInfo }>> {
    return this.post(`/api/machines/${part(id)}/${action}`, {}, MachineSchema)
  }

  renameMachine(id: string, name: string): Promise<Result<{ machine: MachineInfo }>> {
    return this.post(`/api/machines/${part(id)}/rename`, { name }, MachineSchema)
  }

  // ---------- connected apps ----------

  createLink(name: string, peerTalk: boolean): Promise<Result<NewLink>> {
    return this.post('/api/links', { name, peerTalk }, NewLinkSchema)
  }

  setLink(id: string, peerTalk: boolean): Promise<Result<{ link: LinkInfo }>> {
    return this.post(`/api/links/${part(id)}`, { peerTalk }, z.object({ link: LinkInfoSchema }))
  }

  revokeLink(id: string): Promise<Result<{ ok: boolean }>> {
    return this.post(`/api/links/${part(id)}/revoke`, {}, DoneSchema)
  }

  // ---------- history, files, activity ----------

  /** The page of a chat that ends right before a message. */
  messages(view: ChatView, before: string | undefined): Promise<Result<HistoryPage>> {
    const q = new URLSearchParams(historyQuery(view))
    if (before) q.set('before', before)
    return this.get(`/api/messages?${q}`, HistoryPageSchema)
  }

  artifact(name: string, version: number): Promise<Result<ArtifactResponse>> {
    return this.get(`/api/artifacts/${part(name)}?version=${version}`, ArtifactResponseSchema)
  }

  async exportMeeting(id: string): Promise<Result<string>> {
    const r = await this.t.request<unknown>('GET', `/api/meetings/${part(id)}/export`)
    if (!r.ok) return { ok: false, data: null, error: r.error?.message ?? 'export failed', status: r.status }
    return { ok: true, data: r.text ?? '', error: null, status: r.status }
  }

  audit(before?: number, limit = 100): Promise<Result<Audit>> {
    const q = new URLSearchParams({ limit: String(limit) })
    if (before !== undefined) q.set('before', String(before))
    return this.get(`/api/audit?${q}`, AuditSchema)
  }
}

/**
 * The token in a pasted sign-in link (`.../login#t=<token>`), or the input itself when it is a bare token.
 */
export function tokenFromInput(input: string): string {
  const text = input.trim()
  const m = /#(?:[^#\s]*&)?t=([^&#\s]+)/.exec(text)
  if (!m?.[1]) return text
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

/**
 * Reads the sign-in token from the URL fragment (#t=...) and removes it from the address bar and history
 * before anything else can see it. /login becomes the root path.
 */
export function takeFragmentToken(): string | null {
  const hash = location.hash.replace(/^#/, '')
  if (!hash) return null
  const params = new URLSearchParams(hash)
  if (!params.has('t')) return null
  const token = params.get('t')
  const path = location.pathname.replace(/\/login\/?$/, '/')
  history.replaceState(null, '', `${path}${location.search}`)
  return token || null
}
