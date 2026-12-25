// The signed-in page: the list of chats, the open page, and the office.

import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import { useCtl, useOffice, usePage } from '../../app/context'
import { useSelect } from '../../app/observable'
import { type Page, pageKey } from '../../app/router'
import { PageNotices } from '../../ui/Notices'
import { ChatPage } from '../chat/ChatPage'
import { Dialogs } from '../Dialogs'
import { NeedsYouPage } from '../NeedsYouPage'
import { OfficePane } from '../office/OfficePane'
import { SettingsPage } from '../settings/SettingsPage'
import { Divider } from './Divider'
import { Sidebar, useNeedsYou, useUnread } from './Sidebar'

function PageView(props: { page: Page }) {
  switch (props.page.kind) {
    case 'chat':
      return <ChatPage key={pageKey(props.page)} view={props.page.view} />
    case 'needs-you':
      return <NeedsYouPage />
    case 'settings':
      return <SettingsPage tab={props.page.tab} />
  }
}

/** What the browser tab says, so a tab in the background still tells when something waits. */
function useTitle(page: Page): void {
  const unread = useUnread().team
  const waiting = useNeedsYou()
  const name = useOffice((s) => {
    if (page.kind === 'needs-you') return 'Needs you'
    if (page.kind === 'settings') return 'Settings'
    const { view } = page
    if (view.kind === 'agent') return s.agents.get(view.id)?.name ?? 'Agent'
    if (view.kind === 'meeting') return s.meetings.get(view.id)?.topic ?? 'Meeting'
    return view.kind === 'talk' ? 'Agent talk' : 'Team chat'
  })
  useEffect(() => {
    const n = unread + waiting
    document.title = `${n > 0 ? `(${n}) ` : ''}${name} · Officemates`
  }, [unread, waiting, name])
}

export function Shell() {
  const ctl = useCtl()
  const page = usePage()
  const main = useRef<HTMLElement>(null)
  const { size, office, width, drawer } = useSelect(ctl.layout, (l) => l)
  useTitle(page)
  useEffect(() => {
    if (size === 'wide' || (!drawer && !office)) return undefined
    const onKey = (e: KeyboardEvent) => {
      // The key belongs to a dialog first.
      if (e.key === 'Escape' && !e.defaultPrevented && !ctl.dialog.get().open) ctl.layout.showChat()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [size, drawer, office])
  const covered = size !== 'wide' && (drawer || office)
  const root = useRef<HTMLDivElement>(null)
  /** While a panel covers the page the focus is in it, and goes back afterwards to where it was. */
  useLayoutEffect(() => {
    if (!covered) return undefined
    const before = document.activeElement
    root.current?.querySelector<HTMLElement>(office ? '.office' : '.sidebar')?.focus()
    return () => {
      const now = document.activeElement
      if (now && now !== document.body) return
      if (before instanceof HTMLElement && before !== document.body && before.isConnected) before.focus()
      else main.current?.focus()
    }
  }, [covered, office])
  return (
    <div ref={root} class={`shell ${size}`} style={{ '--office-w': `${width}px` }}>
      <button type="button" class="skip btn" inert={covered} onClick={() => main.current?.focus()}>
        Skip to the chat
      </button>
      {size !== 'narrow' || drawer ? <Sidebar /> : null}
      <main ref={main} class="main" tabIndex={-1} inert={covered}>
        <PageView page={page} />
      </main>
      {covered ? (
        <button
          type="button"
          class="scrim"
          aria-label="Back to the chat"
          onClick={() => ctl.layout.showChat()}
        />
      ) : null}
      {office && size === 'wide' ? <Divider /> : null}
      {office ? <OfficePane /> : null}
      <Dialogs />
      <PageNotices />
    </div>
  )
}
