import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import { AgentList } from '../panels/AgentList'
import { Banners, EmptyOffice, Hud, Legend, Toasts, Toolbar } from '../panels/Chrome'
import { ArtifactModal } from '../panels/Feed'
import { Inspector } from '../panels/Inspector'
import { Login } from '../panels/Login'
import { InviteModal } from '../panels/Machines'
import { Panel, sheetHeight } from '../panels/Panel'
import { Ctl, useCtl, useUi } from './context'
import type { Controller } from './controller'

function OfficeView() {
  const ctl = useCtl()
  const canvas = useRef<HTMLCanvasElement>(null)
  const cards = useRef<HTMLDivElement>(null)
  const panelOpen = useUi((u) => u.panelOpen)
  const narrow = useUi((u) => u.narrow)
  const sheet = useUi((u) => u.sheet)
  const inspecting = useUi((u) => u.selected !== null)
  useLayoutEffect(() => {
    if (!canvas.current || !cards.current) return undefined
    const r = ctl.attachRenderer(canvas.current, cards.current)
    return () => {
      r.destroy()
      ctl.renderer = null
    }
  }, [ctl])
  // Keep the office framed in the space the panels leave free.
  useEffect(() => {
    const apply = () => {
      const r = ctl.renderer
      if (!r) return
      const vh = innerHeight
      if (narrow)
        r.setInsets({
          top: 92,
          right: 10,
          bottom: sheetHeight(sheet === 'full' ? 'half' : sheet, vh) + 8,
          left: 10,
        })
      else {
        const panelW =
          Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-w')) || 384
        // The inspector sits on the left: the camera refits into the space beside it.
        const inspW = inspecting
          ? (document.querySelector('.inspector')?.getBoundingClientRect().width ?? 340)
          : 0
        r.setInsets({
          top: 96,
          right: panelOpen ? panelW + 40 : 24,
          bottom: 64,
          left: inspecting ? inspW + 22 + 18 : 24,
        })
      }
      document.documentElement.style.setProperty(
        '--toast-right',
        narrow || !panelOpen ? '0px' : 'calc(var(--panel-w) + 40px)',
      )
      document.documentElement.style.setProperty('--sheet-h', `${sheetHeight(sheet, vh)}px`)
    }
    apply()
    addEventListener('resize', apply)
    return () => removeEventListener('resize', apply)
  }, [ctl, panelOpen, narrow, sheet, inspecting])
  return (
    <>
      <canvas
        id="stage"
        ref={canvas}
        tabIndex={0}
        aria-label="Isometric office: each agent is a character at its machine's desk, in a meeting room, or walking between them. Use the agent list or the panel for details."
      />
      <div class="card-layer" ref={cards} />
    </>
  )
}

function Modals() {
  const ctl = useCtl()
  const modal = useUi((u) => u.modal)
  useEffect(() => {
    if (!modal) return undefined
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') ctl.ui.set({ modal: null })
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [modal, ctl])
  if (!modal) return null
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the backdrop is a mouse shortcut; Escape and the dialog's own buttons close it from the keyboard
    // biome-ignore lint/a11y/useKeyWithClickEvents: see above
    <div
      class="scrim"
      onClick={(e) => {
        if (e.target === e.currentTarget) ctl.ui.set({ modal: null })
      }}
    >
      {modal.kind === 'invite' ? (
        <InviteModal />
      ) : modal.kind === 'artifact' ? (
        <ArtifactModal name={modal.name} version={modal.version} />
      ) : null}
    </div>
  )
}

function Office() {
  const selected = useUi((u) => u.selected)
  const narrow = useUi((u) => u.narrow)
  return (
    <>
      <OfficeView />
      <EmptyOffice />
      <Hud />
      <Toolbar />
      <Banners />
      <Panel />
      {selected ? <Inspector agentId={selected} /> : null}
      {!narrow && <Legend />}
      <Toasts />
      <AgentList />
      <Modals />
    </>
  )
}

function Root() {
  const ctl = useCtl()
  const auth = useUi((u) => u.auth)
  useEffect(() => {
    const onResize = () => ctl.ui.set({ narrow: innerWidth < 760 })
    addEventListener('resize', onResize)
    return () => removeEventListener('resize', onResize)
  }, [ctl])
  if (auth === 'checking') return <div class="login" aria-busy="true" />
  if (auth === 'login') return <Login />
  return <Office />
}

export function App(props: { ctl: Controller }) {
  return (
    <Ctl.Provider value={props.ctl}>
      <Root />
    </Ctl.Provider>
  )
}
