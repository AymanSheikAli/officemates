/** 1204377 -> "1,204,377". Fixed locale so the story reads the same everywhere. */
export function fmt(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

/** One decimal place: 2.94 -> "2.9". */
export function dec1(n: number): string {
  return (Math.round(n * 10) / 10).toFixed(1)
}

/** Durations like "3m41s". */
export function minSec(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds))
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}
