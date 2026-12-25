declare const __OFFICEMATES_VERSION__: string | undefined

/** Runs from source (tests, `tsx`) carry no version number. */
const FROM_SOURCE = '0.0.0-dev'

export const VERSION: string =
  typeof __OFFICEMATES_VERSION__ === 'string' ? __OFFICEMATES_VERSION__ : FROM_SOURCE

/** The first version whose machines can answer the operator and accept the frame fields added with that. */
export const CHAT_VERSION = '0.2.0'

/** Compares the numbers of two versions. A version that cannot be read counts as too old. */
export function isAtLeast(version: string, wanted: string): boolean {
  // What runs from source is the newest there is.
  if (version === FROM_SOURCE) return true
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number)
  const have = parse(version)
  const need = parse(wanted)
  if (!have || !need) return false
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0
    const b = need[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

/** Which of the two is of an older release, if they differ. What runs from source fits every release. */
export function olderOf(page: string, office: string): 'page' | 'office' | null {
  if (page === office || page === FROM_SOURCE || office === FROM_SOURCE) return null
  return isAtLeast(page, office) ? 'office' : 'page'
}
