import { useLayoutEffect, useRef } from 'preact/hooks'
import { useCtl } from '../../app/context'
import { pageHash, type SettingsTab } from '../../app/router'
import { PageHeader } from '../shell/PageHeader'
import { Activity } from './Activity'
import { Apps } from './Apps'
import { Computers } from './Computers'
import { Look } from './Look'
import { Safety } from './Safety'
import { SignIn } from './SignIn'

const TABS: Record<SettingsTab, { label: string; body: () => preact.JSX.Element }> = {
  computers: { label: 'Computers', body: Computers },
  apps: { label: 'Apps', body: Apps },
  safety: { label: 'Safety', body: Safety },
  'sign-in': { label: 'Sign-in', body: SignIn },
  activity: { label: 'Activity', body: Activity },
  look: { label: 'Look', body: Look },
}

export function SettingsPage(props: { tab: SettingsTab }) {
  const ctl = useCtl()
  // Browsers and sign-in links belong to a real hub; the simulated one has none.
  const live = ctl.transport.mode === 'live'
  const Body = TABS[props.tab].body
  const tabs = useRef<HTMLElement>(null)
  // On a phone the tabs are wider than the page.
  useLayoutEffect(() => {
    const open = tabs.current?.querySelector('[aria-current]')
    open?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [props.tab])
  return (
    <section class="page" aria-label="Settings">
      <PageHeader title="Settings" />
      <nav ref={tabs} class="tabs" aria-label="Settings">
        {(Object.keys(TABS) as SettingsTab[])
          .filter((t) => live || t !== 'sign-in')
          .map((t) => (
            <a
              key={t}
              href={pageHash({ kind: 'settings', tab: t })}
              aria-current={t === props.tab ? 'page' : undefined}
            >
              {TABS[t].label}
            </a>
          ))}
      </nav>
      <div class="page-body">
        <div class="column">
          <Body />
        </div>
      </div>
    </section>
  )
}
