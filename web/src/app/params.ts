// What the address can ask for. All of it is for tests and screenshots: it runs the page against a
// simulated hub and never changes how it talks to a real one.

export interface BootParams {
  /** Which simulated office to play: ?fixture=1 is a small team, ?fixture=crowd a busy office. */
  fixture: 'story' | 'crowd' | null
  /** Seconds into its story. */
  t: number
  paused: boolean
  theme: 'day' | 'night' | null
}

export function readParams(search: string): BootParams {
  const q = new URLSearchParams(search)
  const t = Number.parseFloat(q.get('t') ?? '')
  const theme = q.get('theme')
  const fixture = q.get('fixture')
  return {
    fixture: fixture === '1' ? 'story' : fixture === 'crowd' ? 'crowd' : null,
    t: Number.isFinite(t) && t >= 0 ? t : 0,
    paused: q.get('paused') === '1',
    theme: theme === 'day' || theme === 'night' ? theme : null,
  }
}
