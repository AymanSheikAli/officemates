// Requests to other machines. Whoever runs the server sees the address, so even a request that only fetches something
// can carry data out: https://example.com/?note=... Programs that send data in other ways are in network.ts.

import { keepsToItself, plainHost } from '../programs/requests'
import { add } from '../state'
import { snippet } from '../text'
import type { State } from '../types'

/** Reports a request unless it stays on this computer or goes to a well-known place for code and packages. */
export function reportRequest(address: string, via: string | undefined, st: State, what = 'Fetches'): void {
  const host = plainHost(address)
  if (host && keepsToItself(host)) return
  const how = via ? ` (${via})` : ''
  add(st, `${what} ${snippet(host ?? address, 50)}, which can send data out in the URL${how}`)
}

/** Reports a name that is looked up: its owner sees the question. A bare IP address asks nobody. */
export function reportLookup(name: string, via: string, st: State): void {
  if (/^[\d.]+$|:.*:/.test(name) || keepsToItself(name)) return
  add(st, `Looks up ${snippet(name, 50)}, which can send data out in the name (${via})`)
}
