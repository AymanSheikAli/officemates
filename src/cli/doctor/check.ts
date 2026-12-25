export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info'

export interface Check {
  /** Stable name for `doctor --json`. */
  id: string
  status: CheckStatus
  message: string
  /** What to do about it. */
  hint?: string
}

export const JOIN_AGAIN = 'Join again: officemates join <address> <code> --force, or officemates up --force'
export const RESTART_DAEMON = 'officemates daemon stop && officemates daemon start'
