// The bar above every page: what it is, and the way to the parts that do not fit beside it. Below it stands
// what changes everything on the page, such as a pause.

import type { ComponentChildren } from 'preact'
import { useCtl, usePage } from '../../app/context'
import { useSelect } from '../../app/observable'
import { pageHash } from '../../app/router'
import { Icon } from '../../ui/icons'
import { needsYouWords, useNeedsYou } from './Sidebar'
import { Strips } from './Strips'

export function PageHeader(props: {
  title: string
  sub?: ComponentChildren
  face?: ComponentChildren
  /** Buttons that belong to the page. */
  children?: ComponentChildren
}) {
  const ctl = useCtl()
  const page = usePage()
  const waiting = useNeedsYou()
  const { size, office } = useSelect(ctl.layout, (l) => ({ size: l.size, office: l.office }))
  return (
    <>
      <header class="page-head">
        {size === 'narrow' ? (
          <button
            type="button"
            class="btn icon quiet"
            aria-label={`Show the list of chats${waiting > 0 ? `, ${needsYouWords(waiting)}` : ''}`}
            onClick={() => ctl.layout.toggleDrawer(true)}
          >
            <Icon.menu />
          </button>
        ) : null}
        {props.face}
        <div class="what">
          <h1>{props.title}</h1>
          {props.sub ? <p>{props.sub}</p> : null}
        </div>
        {size === 'narrow' && waiting > 0 && page.kind !== 'needs-you' ? (
          <a class="btn needs" href={pageHash({ kind: 'needs-you' })} aria-label={needsYouWords(waiting)}>
            <Icon.alert />
            {waiting > 99 ? '99+' : waiting}
          </a>
        ) : null}
        {props.children}
        {/* It stays while the office lies over the page: the focus comes back to it. */}
        {office && size === 'wide' ? null : (
          <button
            type="button"
            class="btn quiet"
            title="Show the office"
            onClick={() => ctl.layout.toggleOffice(true)}
          >
            <Icon.office />
            <span class="wide-only">Office</span>
          </button>
        )}
      </header>
      <Strips />
    </>
  )
}
