export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'too_large'
  | 'expired'
  | 'pending'
  | 'revoked'
  | 'paused'
  | 'unavailable'
  | 'timeout'
  | 'internal'

export class OfficematesError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'OfficematesError'
  }
}

export const isOfficematesError = (e: unknown): e is OfficematesError => e instanceof OfficematesError

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}
