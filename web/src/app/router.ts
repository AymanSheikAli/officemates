// Which page is open. It lives in the address after the "#", so reloading, the back button and a bookmark
// of a chat work, and the hub never gets to see it.

import { ID_PATTERNS } from '../../../src/shared/ids'
import { type ChatView, chatKey } from '../chat/views'
import { coverOnTop } from './cover'
import { Observable } from './observable'

export const SETTINGS_TABS = ['computers', 'apps', 'safety', 'sign-in', 'activity', 'look'] as const
export type SettingsTab = (typeof SETTINGS_TABS)[number]

export type Page =
  | { kind: 'chat'; view: ChatView }
  | { kind: 'needs-you' }
  | { kind: 'settings'; tab: SettingsTab }

export const HOME: Page = { kind: 'chat', view: { kind: 'team' } }

export function pageHash(p: Page): string {
  if (p.kind === 'needs-you') return '#/needs-you'
  if (p.kind === 'settings') return `#/settings/${p.tab}`
  const v = p.view
  if (v.kind === 'team') return '#/'
  return v.kind === 'talk' ? '#/talk' : `#/${v.kind}/${v.id}`
}

/** Anything that is not a known page is the team chat. */
export function pageFrom(hash: string): Page {
  const [name = '', id = ''] = hash.replace(/^#\/?/, '').split('/')
  if (name === 'needs-you') return { kind: 'needs-you' }
  if (name === 'settings')
    return { kind: 'settings', tab: SETTINGS_TABS.find((t) => t === id) ?? SETTINGS_TABS[0] }
  if (name === 'talk') return { kind: 'chat', view: { kind: 'talk' } }
  if (name === 'agent' && ID_PATTERNS.agent.test(id)) return { kind: 'chat', view: { kind: 'agent', id } }
  if (name === 'meeting' && ID_PATTERNS.room.test(id)) return { kind: 'chat', view: { kind: 'meeting', id } }
  return HOME
}

export const pageKey = (p: Page): string => (p.kind === 'chat' ? chatKey(p.view) : pageHash(p))

export class Router extends Observable<{ page: Page }> {
  constructor() {
    super({ page: pageFrom(location.hash) })
    addEventListener('hashchange', () => this.show(pageFrom(location.hash)))
  }

  private show(page: Page): void {
    if (pageHash(page) !== pageHash(this.get().page)) this.set({ page })
  }

  go(page: Page): void {
    if (pageHash(page) === pageHash(this.get().page)) return
    // A page picked in a panel takes its place: going back leads to the page before, not to the panel.
    if (coverOnTop()) this.replace(page)
    else {
      location.hash = pageHash(page)
      this.show(page)
    }
  }

  /** Leaves a page that does not exist any more, without an entry to go back to. */
  replace(page: Page): void {
    history.replaceState(null, '', pageHash(page))
    this.show(page)
  }

  chat(view: ChatView): void {
    this.go({ kind: 'chat', view })
  }
}
