import { SignInPage } from '../views/SignInPage'
import { Shell } from '../views/shell/Shell'
import { Ctl, useCtl, useOffice } from './context'
import type { Controller } from './controller'
import { useSelect } from './observable'

function Loading() {
  const ctl = useCtl()
  const lost = useOffice(() => ctl.store.conn === 'offline')
  const outdated = useOffice(() => ctl.store.outdated)
  return (
    <main class="loading">
      <img src="./favicon.svg" alt="" width="56" height="56" />
      {outdated === 'page' ? (
        <>
          <p role="status">The office was updated.</p>
          <button type="button" class="btn primary" onClick={() => location.reload()}>
            Reload this page
          </button>
        </>
      ) : outdated === 'office' ? (
        <p role="status">
          The office still runs an older version than the one that is installed. To start the new one, run{' '}
          <code>officemates</code> on its computer.
        </p>
      ) : (
        <p role="status">{lost ? 'The office does not answer. Trying again…' : 'Opening the office…'}</p>
      )}
    </main>
  )
}

function Page() {
  const ctl = useCtl()
  const status = useSelect(ctl.session, (s) => s.status)
  const ready = useOffice((s) => s.ready)
  if (status === 'out') return <SignInPage />
  return status === 'in' && ready ? <Shell /> : <Loading />
}

export function App(props: { ctl: Controller }) {
  return (
    <Ctl.Provider value={props.ctl}>
      <Page />
    </Ctl.Provider>
  )
}
