// What the page tells by itself. Everything outside an open dialog is out of reach, so the notices are drawn
// inside it while there is one, and at the top of the page otherwise.

import { useState } from 'preact/hooks'
import { useCtl } from '../app/context'
import { useSelect } from '../app/observable'
import { Toasts } from './Toasts'

/** Read aloud, never seen: the page shows the same with the card and the count. */
function News() {
  const { news } = useCtl()
  const { id, text } = useSelect(news, (n) => n)
  // What was told before this region was there is not told again.
  const [before] = useState(id)
  return (
    <p class="sr-only" aria-live="polite">
      {id === before ? null : <span key={id}>{text}</span>}
    </p>
  )
}

export function Notices() {
  return (
    <>
      <News />
      <Toasts />
    </>
  )
}

/** The notices of the page itself, while no dialog lies over it. */
export function PageNotices() {
  const open = useSelect(useCtl().dialog, (d) => d.open !== null)
  return open ? null : (
    <div class="notices">
      <Notices />
    </div>
  )
}
