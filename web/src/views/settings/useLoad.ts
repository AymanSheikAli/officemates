import { useCallback, useEffect, useState } from 'preact/hooks'
import type { Result } from '../../net/api'

/** Loads something when the page opens, and again on `reload`. */
export function useLoad<T>(load: () => Promise<Result<T>>): {
  data: T | null
  error: string | null
  reload(): Promise<void>
} {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null })
  const reload = useCallback(async () => {
    const r = await load()
    setState((s) =>
      r.ok && r.data !== null
        ? { data: r.data, error: null }
        : { data: s.data, error: r.error ?? 'This could not be loaded.' },
    )
  }, [])
  useEffect(() => {
    void reload()
  }, [reload])
  return { ...state, reload }
}
