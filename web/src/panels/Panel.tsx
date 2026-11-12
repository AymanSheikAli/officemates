// Side panel with tabs; on phones it becomes a bottom sheet (peek / half / full).

import { useEffect, useRef } from 'preact/hooks'
import { useCtl, useOffice, useUi } from '../app/context'
import type { Tab } from '../app/controller'
import { counters } from '../state/selectors'
import { ApprovalsTab } from './Approvals'
import { AuditTab } from './Audit'
import { FeedTab, MeetingView } from './Feed'
import { IconAudit, IconFeed, IconHand, IconMachines, IconSettings } from './icons'
import { MachinesTab } from './Machines'
import { SettingsTab } from './Settings'

const TABS: { id: Tab; label: string; Icon: () => preact.JSX.Element }[] = [
  { id: 'feed', label: 'Feed', Icon: IconFeed },
  { id: 'machines', label: 'Machines', Icon: IconMachines },
  { id: 'approvals', label: 'Approvals', Icon: IconHand },
  { id: 'audit', label: 'Audit', Icon: IconAudit },
  { id: 'settings', label: 'Settings', Icon: IconSettings },
]

export const SHEET_H = { peek: 76, half: 0.55, full: 0.9 } as const

export function sheetHeight(sheet: 'peek' | 'half' | 'full', vh: number): number {
  return sheet === 'peek' ? SHEET_H.peek : Math.round(vh * SHEET_H[sheet])
}

export function Panel() {
  const ctl = useCtl()
  const tab = useUi((u) => u.tab)
  const open = useUi((u) => u.panelOpen)
  const meeting = useUi((u) => u.meeting)
  const narrow = useUi((u) => u.narrow)
  const sheet = useUi((u) => u.sheet)
  const c = useOffice((s) => counters(s))
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (bodyRef.current && tab !== 'feed') bodyRef.current.scrollTop = 0
  }, [tab])
  const pick = (id: Tab) => {
    if (narrow) {
      if (sheet === 'peek') ctl.ui.set({ tab: id, sheet: 'half' })
      else if (tab === id) ctl.ui.set({ sheet: 'peek' })
      else ctl.ui.set({ tab: id })
    } else ctl.setTab(id)
    if (id !== 'feed') ctl.ui.set({ meeting: null })
  }
  const counts: Partial<Record<Tab, { n: number; alert: boolean }>> = {
    approvals: { n: c.approvalsPending, alert: c.approvalsPending > 0 },
    machines: { n: c.machinesPending, alert: c.machinesPending > 0 },
  }
  const showBody = !narrow || sheet !== 'peek'
  return (
    <aside class={`panel glass${!narrow && !open ? ' closed' : ''}`} aria-label="Office panel" data-chrome>
      {narrow && (
        <button
          type="button"
          class="sheet-handle"
          aria-label={sheet === 'peek' ? 'Expand the panel' : 'Collapse the panel'}
          onClick={() =>
            ctl.ui.set({ sheet: sheet === 'peek' ? 'half' : sheet === 'half' ? 'full' : 'peek' })
          }
        />
      )}
      <div class="tabs" role="tablist" aria-label="Panels">
        {TABS.map(({ id, label, Icon }) => {
          const cnt = counts[id]
          return (
            <button
              key={id}
              type="button"
              role="tab"
              class={`tab${id === 'machines' && c.machinesApproved === 0 ? ' show-lbl' : ''}`}
              id={`tab-${id}`}
              aria-selected={tab === id}
              aria-controls="panel-body"
              aria-label={cnt && cnt.n > 0 ? `${label}, ${cnt.n} waiting` : label}
              onClick={() => pick(id)}
              title={label}
            >
              <Icon />
              <span class="lbl">{label}</span>
              {cnt && cnt.n > 0 ? <span class={`count${cnt.alert ? ' alert' : ''}`}>{cnt.n}</span> : null}
            </button>
          )
        })}
      </div>
      {showBody && (
        <div class="panel-body" id="panel-body" role="tabpanel" aria-labelledby={`tab-${tab}`} ref={bodyRef}>
          {tab === 'feed' ? meeting ? <MeetingView id={meeting} /> : <FeedTab /> : null}
          {tab === 'machines' ? <MachinesTab /> : null}
          {tab === 'approvals' ? <ApprovalsTab /> : null}
          {tab === 'audit' ? <AuditTab /> : null}
          {tab === 'settings' ? <SettingsTab /> : null}
        </div>
      )}
    </aside>
  )
}
