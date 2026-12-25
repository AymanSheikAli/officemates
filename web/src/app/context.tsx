import { createContext } from 'preact'
import { useContext, useEffect, useState } from 'preact/hooks'
import type { Named } from '../chat/mentions'
import type { OfficeState } from '../state/reducer'
import type { Controller } from './controller'
import { useSelect } from './observable'
import type { Page } from './router'

export const Ctl = createContext<Controller | null>(null)

export function useCtl(): Controller {
  const c = useContext(Ctl)
  if (!c) throw new Error('controller missing')
  return c
}

/** A slice of the office state; the component renders again only when that slice changes. */
export function useOffice<T>(sel: (s: OfficeState) => T): T {
  return useSelect(useCtl().state, sel)
}

const sameNames = (a: readonly Named[], b: readonly Named[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => x.agentId === b[i]?.agentId && x.name === b[i].name && x.handle === b[i].handle)

/** Everybody's names, for texts that mention them. It stays the same while agents only work. */
export function useNames(): readonly Named[] {
  return useSelect<OfficeState, readonly Named[]>(useCtl().state, (s) => [...s.agents.values()], sameNames)
}

/** The hub hears what is changed here. */
export function useConnected(): boolean {
  const { store } = useCtl()
  return useOffice(() => store.conn === 'live' || store.conn === 'fixture')
}

export function usePage(): Page {
  return useSelect(useCtl().router, (s) => s.page)
}

/** Wall-clock ms, renewed every `every` ms for relative times and countdowns. */
export function useNow(every = 1000): number {
  const ctl = useCtl()
  const [now, setNow] = useState(() => ctl.now())
  useEffect(() => {
    const id = setInterval(() => setNow(ctl.now()), every)
    return () => clearInterval(id)
  }, [ctl, every])
  return now
}
