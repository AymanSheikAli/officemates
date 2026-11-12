import type { Activity, AgentInfo, Meeting, UiMessage } from '../../../src/shared/protocol'

export function clockTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 10) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

export const VENDORS: Record<AgentInfo['vendor'], string> = {
  'claude-code': 'claude-code',
  codex: 'codex',
  gemini: 'gemini',
  opencode: 'opencode',
  cursor: 'cursor',
  other: 'agent',
}

export const ACTIVITY_COLOR: Record<Activity['kind'], string> = {
  bash: '#5f9a6a',
  edit: '#d0795a',
  read: '#8a7cc0',
  search: '#5b86c4',
  web: '#3f9bb0',
  think: '#8f7f72',
  tool: '#9a6cc0',
  message: '#d26f95',
}

export function stateLabel(a: AgentInfo, dozing: boolean): string {
  if (!a.online || a.status.state === 'offline') return 'offline'
  if (a.status.state === 'idle') return dozing ? 'idle (dozing)' : 'idle'
  return a.status.state
}

export const END_REASONS: Record<NonNullable<Meeting['endReason']>, string> = {
  ended: 'ended by a member',
  'max-turns': 'hit the turn limit',
  'max-duration': 'hit the time limit',
  idle: 'went quiet',
  loop: 'stopped a loop',
  operator: 'ended by you',
}

export function bylineOf(m: UiMessage): string {
  return m.from.kind === 'operator' ? 'you' : m.fromLabel
}

/** "name" from "name@machine". */
export function shortHandle(handle: string): string {
  const i = handle.indexOf('@')
  return i > 0 ? handle.slice(0, i) : handle
}
