// CONTRACT STUB: the policy builder replaces the body; the exported names and types are fixed.

export interface ScrubResult {
  text: string
  count: number
  /** Distinct kinds redacted, e.g. ['aws-access-key', 'jwt']. */
  kinds: string[]
}

/** Replaces secrets with `[REDACTED:<kind>]`. Applied to everything that leaves the machine. */
export function scrub(text: string): ScrubResult {
  return { text, count: 0, kinds: [] }
}
