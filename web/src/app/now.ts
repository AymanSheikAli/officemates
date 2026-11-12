import { useEffect, useState } from 'preact/hooks'
import type { Controller } from './controller'

/** Wall-clock now from the scene clock, refreshed every `ms` (so fixture mode shows its own time). */
export function useNow(ctl: Controller, ms = 1000): number {
  const [now, setNow] = useState(() => ctl.clock.wall(ctl.clock.now()))
  useEffect(() => {
    const id = setInterval(() => setNow(ctl.clock.wall(ctl.clock.now())), ms)
    return () => clearInterval(id)
  }, [ctl, ms])
  return now
}
