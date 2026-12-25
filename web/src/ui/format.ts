// Times and amounts, as short as they can be read.

export function clockTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const DAY = 86_400_000

/** "Today", "Yesterday", "Monday", "12 November", "12 November 2025". */
export function dayName(ts: number, now: number): string {
  const start = (t: number) => new Date(t).setHours(0, 0, 0, 0)
  const days = Math.round((start(now) - start(ts)) / DAY)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  const d = new Date(ts)
  if (days > 1 && days < 7) return d.toLocaleDateString('en-GB', { weekday: 'long' })
  const year = d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const }
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...year })
}

/** For a tooltip: the day and the time. */
export function fullTime(ts: number): string {
  return new Date(ts).toLocaleString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** "now", "2 min", "3 h", "5 days": how long something has lasted. */
export function span(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000)
  if (min < 1) return 'now'
  if (min < 60) return `${min} min`
  const hours = Math.floor(min / 60)
  if (hours < 48) return `${hours} h`
  return `${Math.floor(hours / 24)} days`
}

export const ago = (ms: number): string => (ms < 60_000 ? 'just now' : `${span(ms)} ago`)

/** Time that is left: minutes, and seconds in the last one. */
export function remaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return s > 60 ? `${Math.ceil(s / 60)} min` : `${s} s`
}

/** 4:07 */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

export function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}
