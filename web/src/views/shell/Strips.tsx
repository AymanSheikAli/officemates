// Lines below the bar of a page for what changes everything on it: an update, no connection, or a pause.

import { useLayoutEffect, useRef } from 'preact/hooks'
import { useConnected, useCtl, useOffice } from '../../app/context'
import { Icon } from '../../ui/icons'

export function Strips() {
  const ctl = useCtl()
  const connected = useConnected()
  const outdated = useOffice(() => ctl.store.outdated)
  const paused = useOffice((s) => s.policy?.paused === true)
  const lines = useRef<HTMLDivElement>(null)
  // The notices of the page start below these lines, which wrap on a phone. The style sheet needs their height.
  useLayoutEffect(() => {
    const el = lines.current
    const shell = el?.closest<HTMLElement>('.shell')
    if (!el || !shell) return undefined
    const tell = () => shell.style.setProperty('--strips', `${el.offsetHeight}px`)
    tell()
    const sizes = new ResizeObserver(tell)
    sizes.observe(el)
    return () => sizes.disconnect()
  }, [])
  return (
    <div ref={lines} class="strips">
      {outdated === 'office' ? (
        <p class="strip outdated" role="status">
          <Icon.refresh />
          <span>
            The office still runs an older version than the one that is installed. To start the new one, run{' '}
            <code>officemates</code> on its computer.
          </span>
        </p>
      ) : null}
      {outdated === 'page' ? (
        <p class="strip outdated" role="status">
          <Icon.refresh />
          <span>The office was updated. Reload this page, so that it fits again.</span>
          <button type="button" class="btn small" onClick={() => location.reload()}>
            Reload
          </button>
        </p>
      ) : null}
      {connected ? null : (
        <p class="strip lost" role="status">
          <Icon.refresh />
          <span>The connection to the office is gone. Trying again. What you see may be out of date.</span>
        </p>
      )}
      {paused ? (
        <p class="strip paused" role="status">
          <Icon.pause />
          <span>Your AIs are paused. Messages wait here until you resume, yours too.</span>
          <button type="button" class="btn small" onClick={() => ctl.pause(false)}>
            Resume
          </button>
        </p>
      ) : null}
    </div>
  )
}
