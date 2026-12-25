// What an agent is doing, in the words a person would use. Pure.

import type { Activity, AgentInfo } from '../../../src/shared/protocol'

const HOST = /^[\w-]+(?:\.[\w-]+)+(?::\d+)?$/

/** The last part of a path: the folder is in the tooltip. */
export function fileName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

export function describeActivity(a: Activity): string {
  const label = a.label.trim()
  switch (a.kind) {
    case 'bash':
      return label ? `Running ${label}` : 'Running a command'
    case 'edit':
      return label ? `Editing ${fileName(label)}` : 'Editing a file'
    case 'read':
      return label ? `Reading ${fileName(label)}` : 'Reading a file'
    case 'search':
      return label ? `Searching for ${label}` : 'Searching'
    case 'web':
      if (!label) return 'Reading the web'
      return HOST.test(label) ? `Reading ${label}` : `Searching the web for ${label}`
    case 'tool':
      return label ? `Using ${label.replace('.', ' ')}` : 'Using a tool'
    case 'think':
      return label ? capital(label) : 'Thinking'
    case 'message':
      // Agents know the person who reads this as the operator.
      return label ? capital(label.replace(/ the operator$/, ' you')) : 'Writing a message'
  }
}

export type Presence = 'working' | 'waiting' | 'idle' | 'offline'

export function presenceOf(a: AgentInfo): Presence {
  return a.online ? a.status.state : 'offline'
}

/** One line about an agent for the lists. `needsApproval`: the person has to decide something for it. */
export function describeAgent(a: AgentInfo, needsApproval: boolean): string {
  const presence = presenceOf(a)
  if (presence === 'offline') return 'Offline'
  if (needsApproval) return 'Needs your approval'
  if (presence === 'waiting') return a.status.note ? capital(a.status.note) : 'Waiting'
  if (presence === 'working') return a.status.activity ? describeActivity(a.status.activity) : 'Working'
  return a.status.note ? capital(a.status.note) : 'Idle'
}

/** "a", "a and b", "a, b and c", "a, b and 4 more". */
export function nameList(names: readonly string[], max = 4): string {
  const list = names.length > max ? [...names.slice(0, max - 1), `${names.length - max + 1} more`] : names
  if (list.length < 2) return list[0] ?? ''
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
}
