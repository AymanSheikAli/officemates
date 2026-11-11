import { handshakePayload, signBytes } from './crypto'
import type { KeyObject } from 'node:crypto'
import { OfficematesError } from './errors'
import { type HubInfo, HubInfoSchema } from './protocol'
import { z } from 'zod'

const PairResponseSchema = z.object({
  deviceId: z.string(),
  status: z.enum(['approved', 'pending']),
  hub: HubInfoSchema,
})
export type PairResponse = { deviceId: string; status: 'approved' | 'pending'; hub: HubInfo }

export interface PairRequest {
  hubUrl: string
  code: string
  publicKey: string
  name: string
  hostname: string
  platform: string
  version: string
}

async function readError(res: Response): Promise<OfficematesError> {
  let code = 'internal'
  let message = `hub answered HTTP ${res.status}`
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } }
    if (body.error?.code) code = body.error.code
    if (body.error?.message) message = body.error.message
  } catch {}
  return new OfficematesError(code as never, message)
}

export async function pairDevice(req: PairRequest): Promise<PairResponse> {
  const url = new URL('/api/pair', req.hubUrl)
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: req.code,
      publicKey: req.publicKey,
      name: req.name,
      hostname: req.hostname,
      platform: req.platform,
      version: req.version,
    }),
  })
  if (!res.ok) throw await readError(res)
  return PairResponseSchema.parse(await res.json())
}

/** Polls the pairing status with a signed query (used while waiting for operator approval). */
export async function pairStatus(
  hubUrl: string,
  deviceId: string,
  key: KeyObject,
): Promise<'approved' | 'pending' | 'revoked'> {
  const ts = Date.now()
  const sig = signBytes(key, handshakePayload.pairStatus(deviceId, ts))
  const url = new URL(`/api/pair/${deviceId}`, hubUrl)
  url.searchParams.set('ts', String(ts))
  url.searchParams.set('sig', sig)
  const res = await fetch(url)
  if (!res.ok) throw await readError(res)
  const body = z.object({ status: z.enum(['approved', 'pending', 'revoked']) }).parse(await res.json())
  return body.status
}
