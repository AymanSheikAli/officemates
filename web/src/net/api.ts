// Typed REST helpers on top of a transport. Responses are validated with the shared zod schemas.

import { z } from 'zod'
import { ArtifactMetaSchema, MachineInfoSchema } from '../../../src/shared/protocol'
import type { RestResult, Transport } from './transport'

export const SessionSchema = z.object({
  authenticated: z.boolean(),
  hub: z.object({ id: z.string(), name: z.string(), version: z.string() }),
  demo: z.boolean().optional(),
})
export type Session = z.infer<typeof SessionSchema>

export const InviteSchema = z.object({ code: z.string(), expiresAt: z.number(), joinCommand: z.string() })
export type Invite = z.infer<typeof InviteSchema>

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

export interface Result<T> {
  ok: boolean
  data: T | null
  error: string | null
  status: number
}

function checked<T>(r: RestResult<unknown>, schema: z.ZodType<T>): Result<T> {
  if (!r.ok) return { ok: false, data: null, error: r.error?.message ?? 'request failed', status: r.status }
  const p = schema.safeParse(r.data)
  if (!p.success)
    return { ok: false, data: null, error: 'the hub sent an unexpected response', status: r.status }
  return { ok: true, data: p.data, error: null, status: r.status }
}

export class Api {
  constructor(private readonly t: Transport) {}

  async session(): Promise<Result<Session>> {
    return checked(await this.t.request('GET', '/api/session'), SessionSchema)
  }

  async login(token: string): Promise<Result<{ ok: boolean }>> {
    return checked(await this.t.request('POST', '/api/login', { token }), z.object({ ok: z.boolean() }))
  }

  async logout(): Promise<Result<{ ok: boolean }>> {
    return checked(await this.t.request('POST', '/api/logout', {}), z.object({ ok: z.boolean() }))
  }

  async invite(opts: { autoApprove?: boolean; ttlMinutes?: number }): Promise<Result<Invite>> {
    return checked(await this.t.request('POST', '/api/invites', opts), InviteSchema)
  }

  async machines(): Promise<Result<{ machines: z.infer<typeof MachineInfoSchema>[] }>> {
    return checked(
      await this.t.request('GET', '/api/machines'),
      z.object({ machines: z.array(MachineInfoSchema) }),
    )
  }

  async machine(
    id: string,
    action: 'approve' | 'revoke',
  ): Promise<Result<{ machine: z.infer<typeof MachineInfoSchema> }>> {
    return checked(
      await this.t.request('POST', `/api/machines/${encodeURIComponent(id)}/${action}`, {}),
      z.object({ machine: MachineInfoSchema }),
    )
  }

  async rename(id: string, name: string): Promise<Result<{ machine: z.infer<typeof MachineInfoSchema> }>> {
    return checked(
      await this.t.request('POST', `/api/machines/${encodeURIComponent(id)}/rename`, { name }),
      z.object({ machine: MachineInfoSchema }),
    )
  }

  async artifact(name: string, version?: number): Promise<Result<ArtifactResponse>> {
    const q = version ? `?version=${version}` : ''
    return checked(
      await this.t.request('GET', `/api/artifacts/${encodeURIComponent(name)}${q}`),
      ArtifactResponseSchema,
    )
  }

  async exportMeeting(id: string): Promise<Result<string>> {
    const r = await this.t.request<unknown>('GET', `/api/meetings/${encodeURIComponent(id)}/export`)
    if (!r.ok) return { ok: false, data: null, error: r.error?.message ?? 'export failed', status: r.status }
    return { ok: true, data: r.text ?? '', error: null, status: r.status }
  }

  async audit(before?: number, limit = 100): Promise<Result<Audit>> {
    const q = new URLSearchParams({ limit: String(limit) })
    if (before !== undefined) q.set('before', String(before))
    return checked(await this.t.request('GET', `/api/audit?${q}`), AuditSchema)
  }
}

/**
 * Reads the admin token from the URL fragment (#t=...) and removes it from the address bar and history
 * before anything else can see it. /login becomes the root path.
 */
export function takeFragmentToken(): string | null {
  const hash = location.hash.replace(/^#/, '')
  if (!hash) return null
  const params = new URLSearchParams(hash)
  const token = params.get('t')
  if (!token) return null
  const path = location.pathname.replace(/\/login\/?$/, '/')
  history.replaceState(null, '', `${path}${location.search}`)
  return token
}
