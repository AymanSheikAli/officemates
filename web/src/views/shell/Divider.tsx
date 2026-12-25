// The line between the chat and the office. Drag it, or move it with the arrow keys.

import { useRef } from 'preact/hooks'
import { useCtl } from '../../app/context'
import { useSelect } from '../../app/observable'

const STEP = 32

export function Divider() {
  const ctl = useCtl()
  const width = useSelect(ctl.layout, (l) => l.width)
  const from = useRef<{ x: number; width: number } | null>(null)
  const drag = (e: PointerEvent, done: boolean) => {
    const start = from.current
    if (!start) return
    ctl.layout.resizeOffice(start.width + start.x - e.clientX, done)
    if (done) from.current = null
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a line that can be moved is a separator, and there is no element for it
    <div
      class="divider"
      role="separator"
      aria-orientation="vertical"
      aria-label="Width of the office"
      aria-valuenow={width}
      aria-valuemin={320}
      aria-valuemax={innerWidth}
      title="Drag to resize. Double click for the normal size."
      tabIndex={0}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        from.current = { x: e.clientX, width }
      }}
      onPointerMove={(e) => drag(e, false)}
      onPointerUp={(e) => drag(e, true)}
      onPointerCancel={(e) => drag(e, true)}
      onDblClick={() => ctl.layout.resetOffice()}
      onKeyDown={(e) => {
        const by = e.key === 'ArrowLeft' ? STEP : e.key === 'ArrowRight' ? -STEP : 0
        if (by === 0) return
        e.preventDefault()
        ctl.layout.resizeOffice(width + by, true)
      }}
    />
  )
}
