// The second half of a sign-in. Browsers send the session cookie to every port of a computer, while what a
// page keeps in localStorage stays with its own address: only this page can show both to the office.

import { saved } from '../app/storage'

const NAME = 'page-key'

/** Set when the browser keeps nothing: then the sign-in lasts for as long as this page is open. */
let unsaved: string | null = null

/** Always read again, because another tab may have signed in since. */
export function pageKey(): string | null {
  if (unsaved) return unsaved
  const key = saved.get(NAME)
  return typeof key === 'string' ? key : null
}

export function rememberPageKey(key: string | null): void {
  saved.set(NAME, key)
  unsaved = saved.get(NAME) === key ? null : key
}
