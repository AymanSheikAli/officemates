import { createContext } from 'preact'
import { useContext } from 'preact/hooks'
import type { OfficeState } from '../state/reducer'
import type { Controller, UiState } from './controller'
import { useSelect } from './observable'

export const Ctl = createContext<Controller | null>(null)

export function useCtl(): Controller {
  const c = useContext(Ctl)
  if (!c) throw new Error('controller missing')
  return c
}

export function useOffice<T>(sel: (s: OfficeState) => T): T {
  const c = useCtl()
  return useSelect(c.state, sel)
}

export function useUi<T>(sel: (s: UiState) => T): T {
  const c = useCtl()
  return useSelect(c.ui, sel)
}

/** Re-renders every `ms` (relative times, countdowns). */
export { useNow } from './now'
